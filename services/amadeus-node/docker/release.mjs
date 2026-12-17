import fs from "node:fs";
import path from "node:path";
import { createPublicKey, verify } from "node:crypto";
import { gunzipSync } from "node:zlib";

export const key = "MCowBQYDK2VwAyEAIiGJj0oCvptaX6LmnID2Z+1aDliIZjvf6Gkp+l+VCcY=";
export const url = "https://raw.githubusercontent.com/Master-Ferrari/kurisu/amadeus-node-releases/latest.json";
const limit = 4 * 1024 * 1024;

export function decode(bytes, publicKey = key) {
  if (bytes.length > limit) throw Error("oversize update");
  const { data, signature } = JSON.parse(bytes);
  const blob = Buffer.from(data, "base64");
  const signer = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
  if (!verify(null, blob, signer, Buffer.from(signature, "base64"))) throw Error("invalid update signature");
  const pkg = JSON.parse(gunzipSync(blob, { maxOutputLength: 4 * limit }));
  if (pkg.layout !== "unified" || pkg.format !== 1 || !Number.isSafeInteger(pkg.version) || pkg.version < 1 ||
      !/^[a-f0-9]{40}$/.test(pkg.commit)) throw Error("unsupported node release");
  for (const [name, source] of Object.entries(pkg.files)) {
    if (!/^amadeus-(node|chat-api)\/(?:[\w-]+\/)*[\w-]+\.m?js$/.test(name) ||
        typeof source !== "string") throw Error("invalid update file");
  }
  for (const role of ["link", "engine"]) {
    if (!pkg.files["amadeus-node/docker/" + role + ".mjs"]) throw Error("incomplete node release");
  }
  return pkg;
}

export async function download() {
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw Error("release HTTP " + res.status);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    if ((size += chunk.length) > limit) throw Error("oversize update");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function install(version, role) {
  if (!version) return "/opt/amadeus/amadeus-node/docker/" + role + ".mjs";
  const pkg = decode(fs.readFileSync("/channel/release-" + version));
  if (pkg.version !== version) throw Error("release mismatch");
  const root = fs.mkdtempSync("/tmp/amadeus-");
  for (const [name, source] of Object.entries(pkg.files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source, { flag: "wx" });
  }
  return path.join(root, "amadeus-node/docker", role + ".mjs");
}
