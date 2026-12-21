import fs from "node:fs";
import path from "node:path";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { gzipSync } from "node:zlib";

// Run on the release host. The HTTP service only mounts the output directory.
const [, , keyPath, root, api, dist, catalog, relayArg] = process.argv;
const relayDir = relayArg || path.resolve(api, "../kurisu-relay");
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
function collectTree(srcRoot, prefix, files, skip) {
  for (const rawName of fs.readdirSync(srcRoot, { recursive: true }).sort()) {
    const name = String(rawName).replace(/\\/g, "/");
    if (skip?.(name)) continue;
    const file = path.join(srcRoot, rawName);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) continue;
    if (!stat.isFile() || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(name)) throw Error(name);
    files[prefix + name] = fs.readFileSync(file, "base64");
  }
}
const webDir = path.join(api, "public");
const files = {};
collectTree(webDir, "", files);
const version = Number(/WEB_VERSION = (\d+)/.exec(fs.readFileSync(webDir + "/sdk/version.js", "utf8"))[1]);
const desktop = /DESKTOP_LATEST_VERSION = "([\d.]+)"/.exec(fs.readFileSync(webDir + "/modules/desktop-release.js", "utf8"))[1];
const web = { version, minCoreProtocol: 1, ...blob(gzipSync(JSON.stringify(files))) };
const skipCoreFile = name => {
  const parts = name.split("/");
  const base = parts.at(-1);
  if (parts.some(p => p === "node_modules" || p === ".git" || p.startsWith("."))) return true;
  if (/^\.env/.test(base) || /\.(key|pem|db|db-wal|db-shm|sqlite)$/.test(base)) return true;
  if (/^test.*\.mjs$/.test(base) || /\.test\.mjs$/.test(base)) return true;
  return base === "rules.mjs" || base === "pilot-files";
};
const coreFiles = {};
collectTree(api, "api/", coreFiles, skipCoreFile);
collectTree(relayDir, "relay/", coreFiles, skipCoreFile);
const coreVersion = Number(/CORE_VERSION = (\d+)/.exec(fs.readFileSync(path.join(api, "core-version.mjs"), "utf8"))[1]);
if (!Number.isSafeInteger(coreVersion) || coreVersion < 1) throw Error("invalid CORE_VERSION");
const core = { version: coreVersion, minContainerProtocol: 1, ...blob(gzipSync(JSON.stringify(coreFiles))) };
const native = {};
for (const name of ["KurisuConnect.exe", "Amadeus-macOS-arm64.dmg", "Amadeus-macOS-x86_64.dmg", "Amadeus-Android.apk", "Amadeus-iOS.ipa"]) {
  native[name] = blob(fs.readFileSync(path.join(dist, name)));
}
const packages = [];
if (catalog) for (const { kind, id, version, file } of JSON.parse(fs.readFileSync(catalog))) {
  if (!["plugin", "client"].includes(kind) || !/^[a-z0-9_-]+$/.test(id) || !version) throw Error("invalid package");
  packages.push({ kind, id, version, ...blob(fs.readFileSync(path.resolve(path.dirname(catalog), file))) });
}
const manifest = { schema: 1, sequence: Date.now(), web, core, desktop, native, packages,
  changelog: fs.readFileSync(path.join(api, "CLIENT_CHANGELOG.md"), "utf8").slice(0, 32000) };
const signature = sign(null, Buffer.from(JSON.stringify(manifest)), key).toString("base64");
put("public.pem", createPublicKey(key).export({ type: "spki", format: "pem" }));
put("index.json", JSON.stringify({ manifest, signature }));
console.log({ version, coreVersion, desktop, packages: packages.length });
