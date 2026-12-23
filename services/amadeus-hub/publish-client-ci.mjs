#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_PLATFORMS = new Set(["desktop", "android", "ios"]);
const ALLOWED_FILES = new Set([
  "KurisuConnect.exe",
  "Amadeus-macOS-arm64.dmg",
  "Amadeus-macOS-x86_64.dmg",
  "Amadeus-Android.apk",
  "Amadeus-iOS.ipa",
]);

function sha256File(filePath) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function buildClientManifestUpdate({
  existing = {},
  platform,
  version,
  commit,
  build,
  tag,
  repo,
  filePaths,
}) {
  if (!ALLOWED_PLATFORMS.has(platform)) throw Error(`invalid platform: ${platform}`);
  const ver = String(version || "").trim();
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(ver)) throw Error(`invalid version: ${ver}`);
  if (!/^[a-f0-9]{40}$/.test(String(commit || ""))) throw Error(`invalid commit: ${commit}`);
  const buildNum = Number(build);
  if (!Number.isSafeInteger(buildNum) || buildNum < 1) throw Error(`invalid build: ${build}`);
  const cleanTag = String(tag || "").trim();
  if (!/^[\w.-]+$/.test(cleanTag)) throw Error(`invalid tag: ${cleanTag}`);
  const cleanRepo = String(repo || "").trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(cleanRepo)) throw Error(`invalid repo: ${cleanRepo}`);

  const base = existing && typeof existing === "object" ? { ...existing } : {};
  const prevBuild = Number(base[platform]?.build || 0);
  if (prevBuild > buildNum) {
    return { skipped: true, reason: "older-build", manifest: base };
  }

  const files = {};
  for (const fp of filePaths) {
    const name = path.basename(fp);
    if (!ALLOWED_FILES.has(name)) throw Error(`unexpected client artifact: ${name}`);
    const stat = fs.statSync(fp);
    if (!stat.isFile() || stat.size < 1) throw Error(`empty or missing artifact: ${fp}`);
    files[name] = {
      sha256: sha256File(fp),
      size: stat.size,
      url: `https://github.com/${cleanRepo}/releases/download/${cleanTag}/${name}`,
    };
  }
  if (Object.keys(files).length === 0) throw Error("at least one artifact file is required");

  base.schema = 1;
  base[platform] = {
    version: ver,
    commit,
    build: buildNum,
    tag: cleanTag,
    files,
  };
  return { skipped: false, manifest: base };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let input = null;
  let output = "clients.json";
  let platform = "";
  let version = "";
  let commit = process.env.GITHUB_SHA || "";
  let build = Number(process.env.GITHUB_RUN_NUMBER || 0);
  let tag = "";
  let repo = process.env.GITHUB_REPOSITORY || "Master-Ferrari/kurisu";
  const files = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => {
      if (i + 1 >= args.length) throw Error(`missing value for ${a}`);
      return args[++i];
    };
    if (a === "--in") input = next();
    else if (a === "--out") output = next();
    else if (a === "--platform") platform = next();
    else if (a === "--version") version = next();
    else if (a === "--commit") commit = next();
    else if (a === "--build") build = Number(next());
    else if (a === "--tag") tag = next();
    else if (a === "--repo") repo = next();
    else if (a === "--file") files.push(next());
    else throw Error(`unknown argument: ${a}`);
  }

  let existing = {};
  if (input && fs.existsSync(input)) {
    existing = JSON.parse(fs.readFileSync(input, "utf8"));
  }
  const res = buildClientManifestUpdate({
    existing,
    platform,
    version,
    commit,
    build,
    tag,
    repo,
    filePaths: files,
  });
  fs.writeFileSync(output, JSON.stringify(res.manifest, null, 2) + "\n");
  console.log(JSON.stringify({ skipped: res.skipped, platform, version, build, files: Object.keys(res.manifest[platform]?.files || {}) }));
}
