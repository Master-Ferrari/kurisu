import fs from "node:fs";
import path from "node:path";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { gzipSync } from "node:zlib";

// Run on the release host. The HTTP service only mounts the output directory.
const [, , keyPath, root, api, dist, catalog] = process.argv;
const key = createPrivateKey(fs.readFileSync(keyPath));
if (key.asymmetricKeyType !== "ed25519") throw Error("expected Ed25519 signing key");
const dir = path.join(root, "v1");
fs.mkdirSync(dir, { recursive: true });
function put(name, data) {
  const target = path.join(dir, name);
  fs.writeFileSync(target + ".tmp", data, { mode: 0o644 });
  fs.renameSync(target + ".tmp", target);
}
function blob(data) {
  const sha256 = createHash("sha256").update(data).digest("hex");
  put(sha256, data);
  return { sha256, size: data.length };
}
const webDir = path.join(api, "public");
const files = {};
for (const name of fs.readdirSync(webDir, { recursive: true }).sort()) {
  const file = path.join(webDir, name);
  const stat = fs.lstatSync(file);
  if (stat.isDirectory()) continue;
  if (!stat.isFile() || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(name)) throw Error(name);
  files[name] = fs.readFileSync(file, "base64");
}
const version = Number(/WEB_VERSION = (\d+)/.exec(fs.readFileSync(webDir + "/sdk/version.js", "utf8"))[1]);
const desktop = /DESKTOP_LATEST_VERSION = "([\d.]+)"/.exec(fs.readFileSync(webDir + "/modules/desktop-release.js", "utf8"))[1];
const web = { version, minCoreProtocol: 1, ...blob(gzipSync(JSON.stringify(files))) };
const native = {};
for (const name of ["KurisuConnect.exe", "Amadeus-macOS-arm64.dmg", "Amadeus-macOS-x86_64.dmg", "Amadeus-Android.apk", "Amadeus-iOS.ipa"]) {
  native[name] = blob(fs.readFileSync(path.join(dist, name)));
}
const packages = [];
if (catalog) for (const { kind, id, version, file } of JSON.parse(fs.readFileSync(catalog))) {
  if (!["plugin", "client"].includes(kind) || !/^[a-z0-9_-]+$/.test(id) || !version) throw Error("invalid package");
  packages.push({ kind, id, version, ...blob(fs.readFileSync(path.resolve(path.dirname(catalog), file))) });
}
const manifest = { schema: 1, sequence: Date.now(), web, desktop, native, packages,
  changelog: fs.readFileSync(path.join(api, "CLIENT_CHANGELOG.md"), "utf8").slice(0, 32000) };
const signature = sign(null, Buffer.from(JSON.stringify(manifest)), key).toString("base64");
put("public.pem", createPublicKey(key).export({ type: "spki", format: "pem" }));
put("index.json", JSON.stringify({ manifest, signature }));
console.log({ version, desktop, packages: packages.length });
