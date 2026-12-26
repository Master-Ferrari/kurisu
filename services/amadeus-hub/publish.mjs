import fs from "node:fs";
import path from "node:path";
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const NATIVE_ARTIFACTS = [
  "KurisuConnect.exe",
  "Amadeus-macOS-arm64.dmg",
  "Amadeus-macOS-x86_64.dmg",
  "Amadeus-Android.apk",
  "Amadeus-iOS.ipa",
];

function normalizeChannel(raw) {
  const s = String(raw || "stable").trim().toLowerCase();
  if (s === "stable" || s === "beta") return s;
  throw Error(`invalid hub channel: ${raw}`);
}

function indexRelPath(channel) {
  return channel === "beta" ? "beta/index.json" : "index.json";
}

function installerRelPath(channel) {
  return channel === "beta" ? "core/beta/install.sh" : "core/install.sh";
}

function nodeInstallerRelPath(channel) {
  return channel === "beta" ? "node/beta/install.sh" : "node/install.sh";
}

function workspaceInstallerRelPath(channel) {
  return channel === "beta" ? "workspace/beta/install.sh" : "workspace/install.sh";
}

function atomicWrite(target, data, mode = 0o644) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, target);
}

function loadSigningKey(keyPath) {
  const key = createPrivateKey(fs.readFileSync(keyPath));
  if (key.asymmetricKeyType !== "ed25519") throw Error("expected Ed25519 signing key");
  return key;
}

function readExistingManifest(dir, channel, pubKey) {
  for (const rel of channel === "beta" ? ["beta/index.json", "index.json"] : ["index.json"]) {
    const p = path.join(dir, rel);
    if (!fs.existsSync(p)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      if (pubKey && !verify(null, Buffer.from(JSON.stringify(parsed.manifest)), pubKey, Buffer.from(parsed.signature, "base64"))) {
        continue;
      }
      return parsed.manifest;
    } catch {}
  }
  return null;
}

function readChannelSequence(dir, channel) {
  const p = path.join(dir, indexRelPath(channel));
  if (!fs.existsSync(p)) return 0;
  try {
    const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
    return Number.isSafeInteger(parsed?.manifest?.sequence) ? parsed.manifest.sequence : 0;
  } catch {
    return 0;
  }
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

const skipCoreFile = (name) => {
  const parts = name.split("/");
  const base = parts.at(-1);
  if (parts.some((p) => p === "node_modules" || p === ".git" || p.startsWith("."))) return true;
  if (/^\.env/.test(base) || /\.(key|pem|db|db-wal|db-shm|sqlite)$/.test(base)) return true;
  if (/^test.*\.mjs$/.test(base) || /\.test\.mjs$/.test(base)) return true;
  return base === "rules.mjs" || base === "pilot-files";
};

function packNodeBundle(servicesRoot, nodeVersion, commit, key) {
  const ignorePath = path.join(servicesRoot, "amadeus-node/docker/Dockerfile.dockerignore");
  if (!fs.existsSync(ignorePath)) return null;
  const files = {};
  for (const line of fs.readFileSync(ignorePath, "utf8").split(/\r?\n/)) {
    if (!line.startsWith("!") || (!line.endsWith(".js") && !line.endsWith(".mjs"))) continue;
    if (/\/(bootstrap|release)\.mjs$/.test(line)) continue;
    const rel = line.slice(1);
    const full = path.join(servicesRoot, rel);
    if (!fs.existsSync(full)) throw Error(`missing node file: ${rel}`);
    files[rel] = fs.readFileSync(full, "utf8");
  }
  const safeCommit = /^[a-f0-9]{40}$/.test(String(commit || "")) ? commit : "0".repeat(40);
  const payload = gzipSync(JSON.stringify({
    format: 1,
    layout: "unified",
    version: nodeVersion,
    commit: safeCommit,
    files,
  }));
  return Buffer.from(JSON.stringify({
    data: payload.toString("base64"),
    signature: sign(null, payload, key).toString("base64"),
  }));
}

function packWorkspaceBundle(servicesRoot, workspaceVersion, commit, key) {
  const ignorePath = path.join(servicesRoot, "amadeus-workspace/Dockerfile.dockerignore");
  if (!fs.existsSync(ignorePath)) return null;
  const files = {};
  for (const line of fs.readFileSync(ignorePath, "utf8").split(/\r?\n/)) {
    if (!line.startsWith("!") || (!line.endsWith(".js") && !line.endsWith(".mjs"))) continue;
    if (/\/(bootstrap|release)\.mjs$/.test(line)) continue;
    const rel = line.slice(1);
    const full = path.join(servicesRoot, rel);
    if (!fs.existsSync(full)) throw Error(`missing workspace file: ${rel}`);
    files[rel] = fs.readFileSync(full, "utf8");
  }
  const safeCommit = /^[a-f0-9]{40}$/.test(String(commit || "")) ? commit : "0".repeat(40);
  const payload = gzipSync(JSON.stringify({
    format: 1,
    layout: "workspace",
    version: workspaceVersion,
    commit: safeCommit,
    files,
  }));
  return Buffer.from(JSON.stringify({
    data: payload.toString("base64"),
    signature: sign(null, payload, key).toString("base64"),
  }));
}

export function publishRelease({
  keyPath,
  root,
  api,
  relay = null,
  node = null,
  workspace = null,
  dist = null,
  nativeSpecs = null,
  desktopVersion = null,
  clientsDigest = null,
  catalog = null,
  installer = null,
  nodeInstaller = null,
  workspaceInstaller = null,
  channel = "beta",
  commit = null,
  build = null,
  requireAllNative = false,
}) {
  const ch = normalizeChannel(channel);
  const servicesRoot = path.resolve(api, "..");
  const relayDir = relay || path.join(servicesRoot, "kurisu-relay");
  const nodeDir = node || path.join(servicesRoot, "amadeus-node");
  const workspaceDir = workspace || path.join(servicesRoot, "amadeus-workspace");
  const key = loadSigningKey(keyPath);
  const pubKey = createPublicKey(key);
  const dir = path.join(root, "v1");
  fs.mkdirSync(dir, { recursive: true });

  const put = (name, data) => atomicWrite(path.join(dir, name), data, 0o644);
  const blob = (data) => {
    const sha256 = createHash("sha256").update(data).digest("hex");
    put(sha256, data);
    return { sha256, size: data.length };
  };

  const prevManifest = readExistingManifest(dir, ch, pubKey);
  const prevSeq = readChannelSequence(dir, ch);

  const webDir = path.join(api, "public");
  const files = {};
  collectTree(webDir, "", files);
  const version = Number(/WEB_VERSION = (\d+)/.exec(fs.readFileSync(path.join(webDir, "sdk/version.js"), "utf8"))[1]);
  const localDesktop = /DESKTOP_LATEST_VERSION = "([\d.]+)"/.exec(
    fs.readFileSync(path.join(webDir, "modules/desktop-release.js"), "utf8")
  )[1];
  const web = { version, minCoreProtocol: 1, ...blob(gzipSync(JSON.stringify(files))) };

  const coreFiles = {};
  collectTree(api, "api/", coreFiles, skipCoreFile);
  collectTree(relayDir, "relay/", coreFiles, skipCoreFile);
  const coreVersion = Number(/CORE_VERSION = (\d+)/.exec(fs.readFileSync(path.join(api, "core-version.mjs"), "utf8"))[1]);
  if (!Number.isSafeInteger(coreVersion) || coreVersion < 1) throw Error("invalid CORE_VERSION");
  const core = { version: coreVersion, minContainerProtocol: 1, ...blob(gzipSync(JSON.stringify(coreFiles))) };

  const normalizedCommit = typeof commit === "string" && /^[a-f0-9]{40}$/.test(commit.trim())
    ? commit.trim()
    : null;
  const normalizedBuild = Number.isSafeInteger(Number(build)) && Number(build) > 0
    ? Number(build)
    : null;

  let nodeSpec = prevManifest?.node || null;
  let nodeVersion = nodeSpec?.version || null;
  const nodeVersionPath = path.join(nodeDir, "node-version.mjs");
  if (fs.existsSync(nodeVersionPath)) {
    const m = /NODE_VERSION\s*=\s*(\d+)/.exec(fs.readFileSync(nodeVersionPath, "utf8"));
    const parsedNodeVer = m ? Number(m[1]) : 0;
    if (!Number.isSafeInteger(parsedNodeVer) || parsedNodeVer < 1) throw Error("invalid NODE_VERSION");
    const nodeBytes = packNodeBundle(servicesRoot, parsedNodeVer, normalizedCommit, key);
    if (nodeBytes) {
      nodeVersion = parsedNodeVer;
      nodeSpec = { version: nodeVersion, format: 1, ...blob(nodeBytes) };
    }
  }

  let workspaceSpec = prevManifest?.workspace || null;
  let workspaceVersion = workspaceSpec?.version || null;
  const workspaceVersionPath = path.join(workspaceDir, "workspace-version.mjs");
  if (fs.existsSync(workspaceVersionPath)) {
    const m = /WORKSPACE_VERSION\s*=\s*(\d+)/.exec(fs.readFileSync(workspaceVersionPath, "utf8"));
    const parsedWsVer = m ? Number(m[1]) : 0;
    if (!Number.isSafeInteger(parsedWsVer) || parsedWsVer < 1) throw Error("invalid WORKSPACE_VERSION");
    const wsBytes = packWorkspaceBundle(servicesRoot, parsedWsVer, normalizedCommit, key);
    if (wsBytes) {
      workspaceVersion = parsedWsVer;
      workspaceSpec = { version: workspaceVersion, format: 1, ...blob(wsBytes) };
    }
  }

  const prevNative = prevManifest?.native && typeof prevManifest.native === "object" ? prevManifest.native : {};
  const native = { ...prevNative };
  let updatedNativeCount = 0;
  for (const name of NATIVE_ARTIFACTS) {
    const override = nativeSpecs && Object.hasOwn(nativeSpecs, name) ? nativeSpecs[name] : null;
    if (override) {
      verifyBlobOnDisk(dir, override, `native:${name}`);
      native[name] = { sha256: override.sha256, size: override.size };
      updatedNativeCount++;
      continue;
    }
    const candidate = dist ? path.join(dist, name) : null;
    if (candidate && fs.existsSync(candidate)) {
      native[name] = blob(fs.readFileSync(candidate));
      updatedNativeCount++;
    } else if (requireAllNative && !native[name]) {
      throw Error(`missing native artifact: ${name}`);
    }
  }
  const cleanDesktopOverride = typeof desktopVersion === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(desktopVersion.trim())
    ? desktopVersion.trim()
    : null;
  const desktop = cleanDesktopOverride
    || (updatedNativeCount === NATIVE_ARTIFACTS.length ? localDesktop : (prevManifest?.desktop || localDesktop));

  const cleanClientsDigest = typeof clientsDigest === "string" && /^[a-f0-9]{64}$/.test(clientsDigest)
    ? clientsDigest
    : (typeof prevManifest?.clientsDigest === "string" ? prevManifest.clientsDigest : null);

  let packages = [];
  if (catalog && fs.existsSync(catalog)) {
    for (const { kind, id, version: pkgVer, file } of JSON.parse(fs.readFileSync(catalog, "utf8"))) {
      if (!["plugin", "client"].includes(kind) || !/^[a-z0-9_-]+$/.test(id) || !pkgVer) {
        throw Error("invalid package");
      }
      const pkgPath = path.resolve(path.dirname(catalog), file);
      packages.push({ kind, id, version: pkgVer, ...blob(fs.readFileSync(pkgPath)) });
    }
  } else if (Array.isArray(prevManifest?.packages)) {
    packages = prevManifest.packages;
  }

  const manifest = {
    schema: 1,
    channel: ch,
    sequence: Math.max(Date.now(), prevSeq + 1),
    ...(normalizedCommit ? { commit: normalizedCommit } : {}),
    ...(normalizedBuild ? { build: normalizedBuild } : {}),
    ...(cleanClientsDigest ? { clientsDigest: cleanClientsDigest } : {}),
    web,
    core,
    ...(nodeSpec ? { node: nodeSpec } : {}),
    ...(workspaceSpec ? { workspace: workspaceSpec } : {}),
    desktop,
    native,
    packages,
    changelog: fs.readFileSync(path.join(api, "CLIENT_CHANGELOG.md"), "utf8").slice(0, 32000),
  };
  const signature = sign(null, Buffer.from(JSON.stringify(manifest)), key).toString("base64");
  put("public.pem", pubKey.export({ type: "spki", format: "pem" }));
  put(indexRelPath(ch), JSON.stringify({ manifest, signature }));

  if (installer && fs.existsSync(installer)) {
    atomicWrite(path.join(root, installerRelPath(ch)), fs.readFileSync(installer), 0o644);
  }
  if (nodeInstaller && fs.existsSync(nodeInstaller)) {
    atomicWrite(path.join(root, nodeInstallerRelPath(ch)), fs.readFileSync(nodeInstaller), 0o644);
  }
  if (workspaceInstaller && fs.existsSync(workspaceInstaller)) {
    atomicWrite(path.join(root, workspaceInstallerRelPath(ch)), fs.readFileSync(workspaceInstaller), 0o644);
  }

  return {
    channel: ch,
    sequence: manifest.sequence,
    commit: normalizedCommit,
    build: normalizedBuild,
    clientsDigest: cleanClientsDigest,
    version,
    coreVersion,
    nodeVersion,
    workspaceVersion,
    desktop,
    packages: packages.length,
    native: Object.keys(native).length,
  };
}

export function republishNativeOnly({
  keyPath,
  root,
  channel = "beta",
  nativeSpecs,
  desktopVersion = null,
  clientsDigest = null,
}) {
  const ch = normalizeChannel(channel);
  const key = loadSigningKey(keyPath);
  const pubKey = createPublicKey(key);
  const dir = path.join(root, "v1");
  const prev = readExistingManifest(dir, ch, pubKey);
  if (!prev) throw Error(`existing manifest not found for channel: ${ch}`);
  const prevSeq = readChannelSequence(dir, ch);

  const native = { ...(prev.native || {}) };
  for (const name of NATIVE_ARTIFACTS) {
    const override = nativeSpecs && Object.hasOwn(nativeSpecs, name) ? nativeSpecs[name] : null;
    if (!override) continue;
    verifyBlobOnDisk(dir, override, `native:${name}`);
    native[name] = { sha256: override.sha256, size: override.size };
  }
  const cleanDesktop = typeof desktopVersion === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(desktopVersion.trim())
    ? desktopVersion.trim()
    : prev.desktop;
  const cleanClientsDigest = typeof clientsDigest === "string" && /^[a-f0-9]{64}$/.test(clientsDigest)
    ? clientsDigest
    : prev.clientsDigest;

  const manifest = {
    ...prev,
    channel: ch,
    sequence: Math.max(Date.now(), prevSeq + 1),
    ...(cleanClientsDigest ? { clientsDigest: cleanClientsDigest } : {}),
    desktop: cleanDesktop,
    native,
  };
  const signature = sign(null, Buffer.from(JSON.stringify(manifest)), key).toString("base64");
  atomicWrite(path.join(dir, "public.pem"), pubKey.export({ type: "spki", format: "pem" }), 0o644);
  atomicWrite(path.join(dir, indexRelPath(ch)), JSON.stringify({ manifest, signature }), 0o644);

  return {
    channel: ch,
    sequence: manifest.sequence,
    commit: manifest.commit || null,
    build: manifest.build || null,
    clientsDigest: cleanClientsDigest || null,
    version: manifest.web?.version || null,
    coreVersion: manifest.core?.version || null,
    nodeVersion: manifest.node?.version || null,
    workspaceVersion: manifest.workspace?.version || null,
    desktop: manifest.desktop || null,
    packages: (manifest.packages || []).length,
    native: Object.keys(native).length,
    nativeOnly: true,
  };
}

function verifyBlobOnDisk(dir, spec, label) {
  if (!spec || !/^[a-f0-9]{64}$/.test(spec.sha256) || !Number.isSafeInteger(spec.size) || spec.size < 1) {
    throw Error(`invalid blob spec for ${label}`);
  }
  const blobPath = path.join(dir, spec.sha256);
  if (!fs.existsSync(blobPath)) throw Error(`missing blob for ${label}: ${spec.sha256}`);
  const bytes = fs.readFileSync(blobPath);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== spec.size || actual !== spec.sha256) {
    throw Error(`checksum mismatch for ${label}: ${spec.sha256}`);
  }
}

export function promoteChannel({ keyPath, root, from = "beta", to = "stable" }) {
  const srcChannel = normalizeChannel(from);
  const dstChannel = normalizeChannel(to);
  if (srcChannel === dstChannel) throw Error("source and target channels must differ");
  const key = loadSigningKey(keyPath);
  const pubKey = createPublicKey(key);
  const dir = path.join(root, "v1");
  const srcPath = path.join(dir, indexRelPath(srcChannel));
  if (!fs.existsSync(srcPath)) throw Error(`source channel index not found: ${srcChannel}`);
  const raw = JSON.parse(fs.readFileSync(srcPath, "utf8"));
  if (!raw?.manifest || !raw?.signature ||
      !verify(null, Buffer.from(JSON.stringify(raw.manifest)), pubKey, Buffer.from(raw.signature, "base64"))) {
    throw Error(`invalid signature on ${srcChannel} index`);
  }
  const src = raw.manifest;
  verifyBlobOnDisk(dir, src.web, "web");
  if (src.core) verifyBlobOnDisk(dir, src.core, "core");
  if (src.node) verifyBlobOnDisk(dir, src.node, "node");
  if (src.workspace) verifyBlobOnDisk(dir, src.workspace, "workspace");
  for (const [name, spec] of Object.entries(src.native || {})) {
    verifyBlobOnDisk(dir, spec, `native:${name}`);
  }
  for (const pkg of src.packages || []) {
    verifyBlobOnDisk(dir, pkg, `package:${pkg.id}`);
  }

  const prevDstSeq = readChannelSequence(dir, dstChannel);
  const manifest = {
    ...src,
    channel: dstChannel,
    sequence: Math.max(Date.now(), prevDstSeq + 1, (src.sequence || 0) + 1),
  };
  const signature = sign(null, Buffer.from(JSON.stringify(manifest)), key).toString("base64");
  atomicWrite(path.join(dir, "public.pem"), pubKey.export({ type: "spki", format: "pem" }), 0o644);
  atomicWrite(path.join(dir, indexRelPath(dstChannel)), JSON.stringify({ manifest, signature }), 0o644);

  const srcInstaller = path.join(root, installerRelPath(srcChannel));
  if (fs.existsSync(srcInstaller)) {
    atomicWrite(path.join(root, installerRelPath(dstChannel)), fs.readFileSync(srcInstaller), 0o644);
  }
  const srcNodeInstaller = path.join(root, nodeInstallerRelPath(srcChannel));
  if (fs.existsSync(srcNodeInstaller)) {
    atomicWrite(path.join(root, nodeInstallerRelPath(dstChannel)), fs.readFileSync(srcNodeInstaller), 0o644);
  }
  const srcWorkspaceInstaller = path.join(root, workspaceInstallerRelPath(srcChannel));
  if (fs.existsSync(srcWorkspaceInstaller)) {
    atomicWrite(path.join(root, workspaceInstallerRelPath(dstChannel)), fs.readFileSync(srcWorkspaceInstaller), 0o644);
  }

  return {
    promoted: true,
    from: srcChannel,
    to: dstChannel,
    sequence: manifest.sequence,
    commit: manifest.commit || null,
    build: manifest.build || null,
    version: manifest.web?.version || null,
    coreVersion: manifest.core?.version || null,
    nodeVersion: manifest.node?.version || null,
    workspaceVersion: manifest.workspace?.version || null,
    desktop: manifest.desktop || null,
  };
}

function parseCliArgs(argv) {
  const args = argv.slice(2);
  if (!args.length || args.includes("-h") || args.includes("--help")) {
    return { help: true };
  }
  const hasFlags = args.some((a) => a.startsWith("--"));
  if (!hasFlags) {
    const [keyPath, root, api, dist, catalog, relay] = args;
    return {
      mode: "publish",
      keyPath,
      root,
      api,
      dist: dist || null,
      catalog: catalog || null,
      relay: relay || null,
      channel: "stable",
      requireAllNative: true,
    };
  }
  const opts = { mode: "publish", channel: "stable", from: "beta", to: "stable" };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => {
      if (i + 1 >= args.length) throw Error(`missing value for ${a}`);
      return args[++i];
    };
    if (a === "--promote") opts.mode = "promote";
    else if (a === "--key") opts.keyPath = next();
    else if (a === "--root") opts.root = next();
    else if (a === "--api") opts.api = next();
    else if (a === "--relay") opts.relay = next();
    else if (a === "--node") opts.node = next();
    else if (a === "--workspace") opts.workspace = next();
    else if (a === "--dist") opts.dist = next();
    else if (a === "--catalog") opts.catalog = next();
    else if (a === "--installer") opts.installer = next();
    else if (a === "--node-installer") opts.nodeInstaller = next();
    else if (a === "--workspace-installer") opts.workspaceInstaller = next();
    else if (a === "--channel") opts.channel = next();
    else if (a === "--commit") opts.commit = next();
    else if (a === "--build") opts.build = Number(next());
    else if (a === "--from") opts.from = next();
    else if (a === "--to") opts.to = next();
    else if (a === "--require-all-native") opts.requireAllNative = true;
    else throw Error(`unknown argument: ${a}`);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseCliArgs(process.argv);
  if (opts.help) {
    console.log([
      "Usage:",
      "  node publish.mjs --key KEY --root RELEASES --api API [--relay RELAY] [--node NODE] [--workspace WORKSPACE] [--dist DIST] [--catalog CATALOG] [--installer INSTALL_SH] [--node-installer NODE_INSTALL_SH] [--workspace-installer WORKSPACE_INSTALL_SH] [--channel stable|beta] [--commit SHA] [--build NUM]",
      "  node publish.mjs --promote --key KEY --root RELEASES [--from beta --to stable]",
      "  node publish.mjs KEY RELEASES API DIST CATALOG [RELAY]   (legacy positional form)",
    ].join("\n"));
    process.exit(0);
  }
  if (!opts.keyPath || !opts.root) {
    throw Error("--key and --root are required");
  }
  if (opts.mode === "promote") {
    console.log(JSON.stringify(promoteChannel(opts)));
  } else {
    if (!opts.api) throw Error("--api is required");
    console.log(JSON.stringify(publishRelease(opts)));
  }
}
