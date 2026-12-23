import fs from "node:fs";
import path from "node:path";
import { createPublicKey, verify } from "node:crypto";
import { gunzipSync } from "node:zlib";

// Official Amadeus Hub Ed25519 public key (single root of trust for Core, Node, Web, and Client).
export const key = "MCowBQYDK2VwAyEAWm8HgT+HqfSCMC9y7erIcVupYtljtppI37zRsf4ay4w=";
const limit = 8 * 1024 * 1024;

export function decode(bytes, publicKey = process.env.AMADEUS_HUB_KEY || key) {
  if (bytes.length > limit) throw Error("oversize update");
  const { data, signature } = JSON.parse(bytes);
  const blob = Buffer.from(data, "base64");
  const signer = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
  if (signer.asymmetricKeyType !== "ed25519" ||
      !verify(null, blob, signer, Buffer.from(signature, "base64"))) {
    throw Error("invalid update signature");
  }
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

export function install(version, role, bundledVersion = 0) {
  const file = "/channel/release-" + version;
  if (!version || version <= bundledVersion || !fs.existsSync(file)) {
    return "/opt/amadeus/amadeus-node/docker/" + role + ".mjs";
  }
  const pkg = decode(fs.readFileSync(file));
  if (pkg.version !== version) throw Error("release mismatch");
  const root = fs.mkdtempSync("/tmp/amadeus-");
  for (const [name, source] of Object.entries(pkg.files)) {
    const out = path.join(root, name);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, source, { flag: "wx" });
  }
  return path.join(root, "amadeus-node/docker", role + ".mjs");
}
