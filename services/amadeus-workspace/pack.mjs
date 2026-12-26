import fs from "node:fs";
import path from "node:path";
import { createPrivateKey, sign } from "node:crypto";
import { gzipSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decode } from "./release.mjs";

const defaultServicesRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function collectWorkspaceFiles(servicesRoot = defaultServicesRoot) {
  const ignorePath = path.join(servicesRoot, "amadeus-workspace/Dockerfile.dockerignore");
  const files = {};
  for (const line of fs.readFileSync(ignorePath, "utf8").split(/\r?\n/)) {
    if (!line.startsWith("!") || (!line.endsWith(".js") && !line.endsWith(".mjs"))) continue;
    if (/\/(bootstrap|release)\.mjs$/.test(line)) continue;
    const rel = line.slice(1);
    files[rel] = fs.readFileSync(path.join(servicesRoot, rel), "utf8");
  }
  return files;
}

export function pack(version, commit, signer, extra = {}, servicesRoot = defaultServicesRoot) {
  const files = collectWorkspaceFiles(servicesRoot);
  const blob = gzipSync(JSON.stringify({
    format: 1,
    layout: "workspace",
    version,
    commit,
    files: { ...files, ...extra },
  }));
  return Buffer.from(JSON.stringify({
    data: blob.toString("base64"),
    signature: sign(null, blob, signer).toString("base64"),
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const version = Number(process.env.WORKSPACE_VERSION || process.env.GITHUB_RUN_NUMBER);
  const signer = createPrivateKey({ key: Buffer.from(process.env.SIGNING_KEY, "base64"), format: "der", type: "pkcs8" });
  const bytes = pack(version, process.env.GITHUB_SHA, signer);
  decode(bytes);
  fs.writeFileSync("latest.json", bytes);
  fs.writeFileSync("version.txt", String(version));
}
