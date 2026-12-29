#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publishRelease, republishNativeOnly } from "./publish.mjs";

// Pulls the latest CI-verified releases from amadeus-core-releases/image.txt
// and amadeus-client-releases/clients.json, verifies checksums, and signs & publishes
// the unified bundle (core + node + web + client + catalog) to the Hub beta channel.
const DEFAULT_REPO = "Master-Ferrari/kurisu";
const ALLOWED_NATIVE_FILES = new Set([
  "KurisuConnect.exe",
  "Amadeus-macOS-arm64.dmg",
  "Amadeus-macOS-x86_64.dmg",
  "Amadeus-Android.apk",
  "Amadeus-iOS.ipa",
]);
const MAX_NATIVE_BYTES = 256 * 1024 * 1024;

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

export function validateTarArchive(archivePath) {
  const listOut = execFileSync("tar", ["-tzf", archivePath], {
    stdio: "pipe",
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const entries = listOut.split(/\r?\n/).filter(Boolean);
  if (!entries.length) throw Error("empty tar archive");
  for (const entry of entries) {
    if (/[\x00-\x1f]/.test(entry) || entry.startsWith("/") || entry.startsWith("\\") || entry.includes("\\") || /^[a-zA-Z]:/.test(entry)) {
      throw Error(`unsafe tar path: ${entry}`);
    }
    const clean = entry.replace(/\/+$/, "");
    if (!clean) throw Error(`unsafe tar path: ${entry}`);
    const parts = clean.split("/");
    if (parts.some((p) => !p || p === "." || p === "..")) {
      throw Error(`unsafe tar path traversal: ${entry}`);
    }
  }
  const verboseOut = execFileSync("tar", ["-tvzf", archivePath], {
    stdio: "pipe",
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const verboseLines = verboseOut.split(/\r?\n/).filter(Boolean);
  if (!verboseLines.length) throw Error("empty tar listing");
  for (const line of verboseLines) {
    const kind = line[0];
    if (kind !== "-" && kind !== "d") {
      throw Error(`unsafe tar entry type (${kind}): ${line}`);
    }
  }
}

function parseImageLine(text) {
  const parts = String(text || "").trim().split(/\s+/);
  const [commit, buildRaw, amd64, arm64, cliSha] = parts;
  const build = Number(buildRaw);
  if (!/^[a-f0-9]{40}$/.test(commit || "") ||
      !Number.isSafeInteger(build) || build < 1 ||
      !/^[a-f0-9]{64}$/.test(amd64 || "") ||
      !/^[a-f0-9]{64}$/.test(arm64 || "") ||
      !/^[a-f0-9]{64}$/.test(cliSha || "")) {
    throw Error("invalid amadeus-core-releases/image.txt format");
  }
  return { commit, build, amd64, arm64, cliSha };
}

function parseClientsManifest(rawBuf, repo) {
  if (!rawBuf) return null;
  const parsed = JSON.parse(rawBuf.toString("utf8"));
  if (!parsed || typeof parsed !== "object") return null;
  const expectedPrefix = `https://github.com/${repo}/releases/download/`;
  const files = {};
  let desktopVersion = null;
  for (const platform of ["desktop", "android", "ios"]) {
    const entry = parsed[platform];
    if (!entry || typeof entry !== "object") continue;
    if (platform === "desktop" && typeof entry.version === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(entry.version.trim())) {
      desktopVersion = entry.version.trim();
    }
    if (!entry.files || typeof entry.files !== "object") continue;
    for (const [name, spec] of Object.entries(entry.files)) {
      if (!ALLOWED_NATIVE_FILES.has(name)) continue;
      if (!spec || !/^[a-f0-9]{64}$/.test(spec.sha256 || "") ||
          !Number.isSafeInteger(spec.size) || spec.size < 1 || spec.size > MAX_NATIVE_BYTES ||
          typeof spec.url !== "string" || !spec.url.startsWith(expectedPrefix)) {
        throw Error(`invalid client artifact spec in clients.json: ${name}`);
      }
      files[name] = { sha256: spec.sha256, size: spec.size, url: spec.url };
    }
  }
  if (!Object.keys(files).length && !desktopVersion) return null;
  const canonical = JSON.stringify({
    desktopVersion,
    files: Object.keys(files).sort().map((k) => [k, files[k].sha256, files[k].size]),
  });
  return {
    desktopVersion,
    files,
    digest: sha256Buffer(Buffer.from(canonical)),
  };
}

function readCurrentBetaMeta(root) {
  const indexPath = path.join(root, "v1/beta/index.json");
  if (!fs.existsSync(indexPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    return {
      commit: parsed?.manifest?.commit || null,
      build: parsed?.manifest?.build || null,
      clientsDigest: parsed?.manifest?.clientsDigest || null,
      webVersion: parsed?.manifest?.web?.version || null,
      coreVersion: parsed?.manifest?.core?.version || null,
      nodeVersion: parsed?.manifest?.node?.version || null,
      workspaceVersion: parsed?.manifest?.workspace?.version || null,
      desktop: parsed?.manifest?.desktop || null,
    };
  } catch {
    return null;
  }
}

async function fetchBuffer(url, maxBytes, { allowNotFound = false } = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (allowNotFound && res.status === 404) return null;
  if (!res.ok) throw Error(`HTTP ${res.status} fetching ${url}`);
  const chunks = [];
  let total = 0;
  for await (const chunk of res.body) {
    total += chunk.length;
    if (total > maxBytes) throw Error(`response too large from ${url}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function ensureClientBlobs(root, clients, fetchImpl) {
  if (!clients || !Object.keys(clients.files).length) return null;
  const v1Dir = path.join(root, "v1");
  fs.mkdirSync(v1Dir, { recursive: true });
  const specs = {};
  for (const [name, spec] of Object.entries(clients.files)) {
    const blobPath = path.join(v1Dir, spec.sha256);
    let haveValid = false;
    if (fs.existsSync(blobPath)) {
      try {
        const st = fs.statSync(blobPath);
        if (st.size === spec.size && sha256File(blobPath) === spec.sha256) {
          haveValid = true;
        }
      } catch {}
    }
    if (!haveValid) {
      const bytes = await fetchImpl(spec.url, MAX_NATIVE_BYTES);
      if (!bytes || bytes.length !== spec.size || sha256Buffer(bytes) !== spec.sha256) {
        throw Error(`client artifact checksum mismatch for ${name}`);
      }
      const tmp = `${blobPath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, bytes, { mode: 0o644 });
      fs.renameSync(tmp, blobPath);
    }
    specs[name] = { sha256: spec.sha256, size: spec.size };
  }
  return specs;
}

export async function syncBetaFromCi({
  keyPath,
  root,
  dist = null,
  repo = DEFAULT_REPO,
  force = false,
  fetchImpl = fetchBuffer,
} = {}) {
  if (!keyPath || !root) throw Error("keyPath and root are required");
  fs.mkdirSync(root, { recursive: true });

  const lockPath = path.join(root, ".sync-beta.lock");
  let lockFd = null;
  try {
    lockFd = fs.openSync(lockPath, "wx", 0o600);
    fs.writeFileSync(lockFd, `${process.pid} ${Date.now()}\n`);
  } catch (err) {
    if (err?.code === "EEXIST") {
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > 10 * 60_000) {
          fs.rmSync(lockPath, { force: true });
          lockFd = fs.openSync(lockPath, "wx", 0o600);
          fs.writeFileSync(lockFd, `${process.pid} ${Date.now()}\n`);
        } else {
          return { skipped: true, reason: "locked" };
        }
      } catch {
        return { skipped: true, reason: "locked" };
      }
    } else {
      throw err;
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-hub-beta-"));
  try {
    const imageUrl = `https://raw.githubusercontent.com/${repo}/amadeus-core-releases/image.txt`;
    const clientsUrl = `https://raw.githubusercontent.com/${repo}/amadeus-client-releases/clients.json`;
    const [imageBuf, clientsBuf] = await Promise.all([
      fetchImpl(imageUrl, 64 * 1024),
      fetchImpl(clientsUrl, 256 * 1024, { allowNotFound: true }).catch(() => null),
    ]);
    const release = parseImageLine(imageBuf.toString("utf8"));
    const clients = parseClientsManifest(clientsBuf, repo);
    const current = readCurrentBetaMeta(root);

    const coreChanged = !current || current.commit !== release.commit || current.build !== release.build;
    const clientsChanged = Boolean(clients?.digest) && current?.clientsDigest !== clients.digest;

    if (!force && coreChanged && Number.isSafeInteger(current?.build) && release.build <= current.build) {
      return {
        skipped: true,
        reason: "build-rollback",
        commit: current.commit,
        build: current.build,
        staleCommit: release.commit,
        staleBuild: release.build,
        clientsDigest: current.clientsDigest,
        version: current.webVersion,
        coreVersion: current.coreVersion,
        nodeVersion: current.nodeVersion,
        workspaceVersion: current.workspaceVersion,
        desktop: current.desktop,
      };
    }

    if (!force && !coreChanged && !clientsChanged) {
      return {
        skipped: true,
        reason: "up-to-date",
        commit: release.commit,
        build: release.build,
        clientsDigest: current.clientsDigest,
        version: current.webVersion,
        coreVersion: current.coreVersion,
        nodeVersion: current.nodeVersion,
        workspaceVersion: current.workspaceVersion,
        desktop: current.desktop,
      };
    }

    const nativeSpecs = await ensureClientBlobs(root, clients, fetchImpl);

    if (!force && !coreChanged && clientsChanged && current) {
      const result = republishNativeOnly({
        keyPath,
        root,
        channel: "beta",
        nativeSpecs,
        desktopVersion: clients?.desktopVersion || null,
        clientsDigest: clients?.digest || null,
      });
      return { published: true, ...result };
    }

    const archiveUrl = `https://github.com/${repo}/archive/${release.commit}.tar.gz`;
    const archiveBytes = await fetchImpl(archiveUrl, 128 * 1024 * 1024);
    const archivePath = path.join(tmpDir, "src.tar.gz");
    fs.writeFileSync(archivePath, archiveBytes);
    validateTarArchive(archivePath);
    const extractDir = path.join(tmpDir, "src");
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync(
      "tar",
      ["-xzf", archivePath, "-C", extractDir, "--strip-components=1", "--no-same-owner", "--no-same-permissions"],
      { stdio: "pipe" }
    );

    const cliPath = path.join(extractDir, "services/amadeus-core/amadeus");
    if (!fs.existsSync(cliPath)) throw Error("services/amadeus-core/amadeus missing in archive");
    const actualCliSha = sha256File(cliPath);
    if (actualCliSha !== release.cliSha) {
      throw Error(`cli checksum mismatch: expected ${release.cliSha}, got ${actualCliSha}`);
    }

    const apiDir = path.join(extractDir, "services/amadeus-chat-api");
    const relayDir = path.join(extractDir, "services/kurisu-relay");
    const nodeDir = path.join(extractDir, "services/amadeus-node");
    const workspaceDir = path.join(extractDir, "services/amadeus-workspace");
    const catalogPath = path.join(extractDir, "services/amadeus-hub/catalog.json");
    const installerPath = path.join(extractDir, "services/amadeus-core/install.sh");
    const nodeInstallerPath = path.join(extractDir, "services/amadeus-node/docker/install.sh");
    const workspaceInstallerPath = path.join(extractDir, "services/amadeus-workspace/install.sh");

    const result = publishRelease({
      keyPath,
      root,
      api: apiDir,
      relay: relayDir,
      node: fs.existsSync(nodeDir) ? nodeDir : null,
      workspace: fs.existsSync(workspaceDir) ? workspaceDir : null,
      dist: dist && fs.existsSync(dist) ? dist : null,
      nativeSpecs,
      desktopVersion: clients?.desktopVersion || null,
      clientsDigest: clients?.digest || null,
      catalog: fs.existsSync(catalogPath) ? catalogPath : null,
      installer: fs.existsSync(installerPath) ? installerPath : null,
      nodeInstaller: fs.existsSync(nodeInstallerPath) ? nodeInstallerPath : null,
      workspaceInstaller: fs.existsSync(workspaceInstallerPath) ? workspaceInstallerPath : null,
      channel: "beta",
      commit: release.commit,
      build: release.build,
      requireAllNative: false,
    });
    return { published: true, ...result };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (lockFd !== null) {
      try { fs.closeSync(lockFd); } catch {}
      try { fs.rmSync(lockPath, { force: true }); } catch {}
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let keyPath = process.env.AMADEUS_HUB_SIGNING_KEY_PATH || "/opt/amadeus-hub/keys/release.pem";
  let root = process.env.AMADEUS_HUB_RELEASES_DIR || "/opt/amadeus-hub/releases";
  let dist = process.env.AMADEUS_HUB_DIST_DIR || "/opt/kurisu-connect/dist";
  let repo = process.env.AMADEUS_HUB_REPO || DEFAULT_REPO;
  let force = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => {
      if (i + 1 >= args.length) throw Error(`missing value for ${a}`);
      return args[++i];
    };
    if (a === "--key") keyPath = next();
    else if (a === "--root") root = next();
    else if (a === "--dist") dist = next();
    else if (a === "--repo") repo = next();
    else if (a === "--force") force = true;
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node sync-beta.mjs [--key PATH] [--root DIR] [--dist DIR] [--repo OWNER/REPO] [--force]");
      process.exit(0);
    } else {
      throw Error(`unknown argument: ${a}`);
    }
  }

  syncBetaFromCi({ keyPath, root, dist, repo, force })
    .then((res) => console.log(JSON.stringify(res)))
    .catch((err) => {
      console.error(`[amadeus-hub-sync] ${err?.message || err}`);
      process.exit(1);
    });
}
