#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { publishRelease } from "./publish.mjs";

// Pulls the latest CI-verified release from amadeus-core-releases/image.txt
// and signs & publishes it to the Hub beta channel using the local Ed25519 key.
const DEFAULT_REPO = "Master-Ferrari/kurisu";

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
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

function readCurrentBetaMeta(root) {
  const indexPath = path.join(root, "v1/beta/index.json");
  if (!fs.existsSync(indexPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
    return {
      commit: parsed?.manifest?.commit || null,
      build: parsed?.manifest?.build || null,
      webVersion: parsed?.manifest?.web?.version || null,
      coreVersion: parsed?.manifest?.core?.version || null,
    };
  } catch {
    return null;
  }
}

async function fetchBuffer(url, maxBytes) {
  const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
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
    const imageText = (await fetchImpl(imageUrl, 64 * 1024)).toString("utf8");
    const release = parseImageLine(imageText);
    const current = readCurrentBetaMeta(root);
    if (!force && current && current.commit === release.commit && current.build === release.build) {
      return {
        skipped: true,
        reason: "up-to-date",
        commit: release.commit,
        build: release.build,
        version: current.webVersion,
        coreVersion: current.coreVersion,
      };
    }

    const archiveUrl = `https://github.com/${repo}/archive/${release.commit}.tar.gz`;
    const archiveBytes = await fetchImpl(archiveUrl, 128 * 1024 * 1024);
    const archivePath = path.join(tmpDir, "src.tar.gz");
    fs.writeFileSync(archivePath, archiveBytes);
    const extractDir = path.join(tmpDir, "src");
    fs.mkdirSync(extractDir, { recursive: true });
    execFileSync("tar", ["-xzf", archivePath, "-C", extractDir, "--strip-components=1"], { stdio: "pipe" });

    const cliPath = path.join(extractDir, "services/amadeus-core/amadeus");
    if (!fs.existsSync(cliPath)) throw Error("services/amadeus-core/amadeus missing in archive");
    const actualCliSha = sha256File(cliPath);
    if (actualCliSha !== release.cliSha) {
      throw Error(`cli checksum mismatch: expected ${release.cliSha}, got ${actualCliSha}`);
    }

    const apiDir = path.join(extractDir, "services/amadeus-chat-api");
    const relayDir = path.join(extractDir, "services/kurisu-relay");
    const nodeDir = path.join(extractDir, "services/amadeus-node");
    const catalogPath = path.join(extractDir, "services/amadeus-hub/catalog.json");
    const installerPath = path.join(extractDir, "services/amadeus-core/install.sh");

    const result = publishRelease({
      keyPath,
      root,
      api: apiDir,
      relay: relayDir,
      node: fs.existsSync(nodeDir) ? nodeDir : null,
      dist: dist && fs.existsSync(dist) ? dist : null,
      catalog: fs.existsSync(catalogPath) ? catalogPath : null,
      installer: fs.existsSync(installerPath) ? installerPath : null,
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
