import fs from "node:fs";
import { createPrivateKey, sign } from "node:crypto";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { decode } from "./release.mjs";

const root = new URL("../../", import.meta.url);
const files = {};
for (const line of fs.readFileSync(new URL("Dockerfile.dockerignore", import.meta.url), "utf8").split(/\r?\n/)) {
  if (!line.startsWith("!") || !line.endsWith(".js") && !line.endsWith(".mjs")) continue;
  if (/\/(bootstrap|release)\.mjs$/.test(line)) continue;
  files[line.slice(1)] = fs.readFileSync(new URL(line.slice(1), root), "utf8");
}
export function pack(version, commit, signer, extra = {}) {
  const blob = gzipSync(JSON.stringify({ format: 1, layout: "unified", version, commit, files: { ...files, ...extra } }));
  return Buffer.from(JSON.stringify({ data: blob.toString("base64"), signature: sign(null, blob, signer).toString("base64") }));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const version = Number(process.env.GITHUB_RUN_NUMBER);
  const signer = createPrivateKey({ key: Buffer.from(process.env.SIGNING_KEY, "base64"), format: "der", type: "pkcs8" });
  const bytes = pack(version, process.env.GITHUB_SHA, signer);
  decode(bytes);
  fs.writeFileSync("latest.json", bytes);
  fs.writeFileSync("version.txt", String(version));
}
