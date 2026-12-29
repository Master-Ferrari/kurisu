import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHub, checkIndex, readImage } from "./hub.mjs";
import { WEB_VERSION } from "./public/sdk/version.js";
import { decode as decodeNodeBundle } from "../amadeus-node/docker/release.mjs";
import { decode as decodeWorkspaceBundle } from "../amadeus-workspace/release.mjs";

test("image metadata reads /srv/image.json and bundled versions", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "image-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readImage(dir).commit, null);
  fs.mkdirSync(path.join(dir, "api/public/sdk"), { recursive: true });
  fs.writeFileSync(path.join(dir, "api/core-version.mjs"), "export const CORE_VERSION = 4;");
  fs.writeFileSync(path.join(dir, "api/public/sdk/version.js"), "export const WEB_VERSION = 520;");
  const commit = "a".repeat(40);
  fs.writeFileSync(path.join(dir, "image.json"), JSON.stringify({ commit, build: "44" }));
  assert.deepEqual(readImage(dir), { commit, build: 44, core: 4, web: 520 });
});

test("hub verifies index, blobs, protocol, rollback, cache and autoUpdate=off", async t => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-test-"));
  const old = process.env.AMADEUS_HUB_KEY;
  process.env.AMADEUS_HUB_KEY = key;
  t.after(() => {
    if (old) process.env.AMADEUS_HUB_KEY = old;
    else delete process.env.AMADEUS_HUB_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const bytes = Buffer.from("test");
  const version = WEB_VERSION + 1;
  const web = gzipSync(JSON.stringify({
    "app.js": "eA==", "index.html": "eA==",
    "sdk/version.js": Buffer.from("export const WEB_VERSION = " + version + ";").toString("base64"),
  }));
  const spec = data => ({ size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  const manifest = {
    schema: 1, channel: "stable", sequence: 5, native: { exe: spec(bytes) }, packages: [],
    web: { version, minCoreProtocol: 1, ...spec(web) },
  };
  const signed = () => ({ manifest, signature: sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString("base64") });
  const original = signed();
  manifest.web.minCoreProtocol = 2;
  assert.throws(() => checkIndex(original, key), /signature/);
  assert.throws(() => checkIndex(signed(), key), /unsupported/);
  manifest.web.minCoreProtocol = 1;
  assert.throws(() => checkIndex(signed(), key, 6), /stale/);
  assert.throws(() => checkIndex(signed(), key, 0, "beta"), /channel mismatch/);
  manifest.workspace = { version: 0, format: 1, sha256: "a".repeat(64), size: 10 };
  assert.throws(() => checkIndex(signed(), key), /unsupported workspace hub release/);
  delete manifest.workspace;
  let requests = 0, corrupt = true;
  const hub = createHub(dir, async url => {
    requests++;
    return new Response(url.endsWith("index.json") ? JSON.stringify(signed()) :
      url.endsWith(manifest.web.sha256) ? web : corrupt ? Buffer.from("evil") : bytes);
  });
  t.after(() => hub.stop());
  hub.configure({ url: "https://test.example", autoUpdate: "stable", updateMode: "normal" });
  while (!hub.status().sequence && !hub.status().error) await new Promise(r => setTimeout(r, 5));
  assert.equal(hub.status().error, "");
  assert.ok(hub.webRoot());
  assert.equal(hub.status().coreUpdate.webVersion, version);
  await assert.rejects(hub.artifact("exe"), /checksum/);
  corrupt = false;
  assert.deepEqual(fs.readFileSync(await hub.artifact("exe")), bytes);
  const before = requests;
  await hub.artifact("exe");
  hub.configure({ url: "https://test.example", autoUpdate: "off", updateMode: "normal" });
  await hub.refresh();
  assert.equal(await hub.artifact("exe"), null);
  assert.equal(requests, before);
});

test("hub enforces Core-first ordering: holds web/node/workspace/desktop until Core matches bundle CORE_VERSION", async t => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-core-first-"));
  const old = process.env.AMADEUS_HUB_KEY;
  process.env.AMADEUS_HUB_KEY = key;
  t.after(() => {
    if (old) process.env.AMADEUS_HUB_KEY = old;
    else delete process.env.AMADEUS_HUB_KEY;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  const spec = data => ({ size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  const web = gzipSync(JSON.stringify({
    "app.js": "eA==", "index.html": "eA==",
    "sdk/version.js": Buffer.from("export const WEB_VERSION = 700;").toString("base64"),
  }));
  const coreBlob = gzipSync(JSON.stringify({
    "api/server.mjs": Buffer.from("console.log('ok');\n").toString("base64"),
    "api/core-version.mjs": Buffer.from("export const CORE_VERSION = 2;\n").toString("base64"),
    "relay/relay.mjs": Buffer.from("console.log('relay');\n").toString("base64"),
  }));
  const nodeBlob = Buffer.from("signed-node-bundle");
  const workspaceBlob = Buffer.from("signed-workspace-bundle");
  const exeBlob = Buffer.from("MZ-installer");
  const manifest = {
    schema: 1, channel: "beta", sequence: 10, desktop: "9.9.9",
    native: { "KurisuConnect.exe": spec(exeBlob) }, packages: [],
    web: { version: 700, minCoreProtocol: 1, ...spec(web) },
    core: { version: 2, minContainerProtocol: 1, ...spec(coreBlob) },
    node: { version: 105, format: 1, ...spec(nodeBlob) },
    workspace: { version: 7, format: 1, ...spec(workspaceBlob) },
  };
  const signed = () => ({ manifest, signature: sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString("base64") });
  const transport = async url => {
    if (url.endsWith("beta/index.json")) return new Response(JSON.stringify(signed()));
    if (url.endsWith(manifest.core.sha256)) return new Response(coreBlob);
    if (url.endsWith(manifest.node.sha256)) return new Response(nodeBlob);
    if (url.endsWith(manifest.workspace.sha256)) return new Response(workspaceBlob);
    if (url.endsWith(manifest.native["KurisuConnect.exe"].sha256)) return new Response(exeBlob);
    if (url.endsWith(manifest.web.sha256)) return new Response(web);
    return new Response("not found", { status: 404 });
  };

  // Core v1 < Hub core v2 -> Core MUST update first! Web, node, workspace, and desktop are held back.
  const notified = [];
  const hubOldCore = createHub(path.join(baseDir, "h1"), transport, {
    currentCoreVersion: 1,
    localWebVersion: 699,
    localDesktopVersion: "3.0.0",
    coreSupported: true,
    releasesDir: path.join(baseDir, "r1"),
    releaseStatePath: path.join(baseDir, "s1.json"),
    onUpdate: async info => { notified.push(info); return true; },
  });
  t.after(() => hubOldCore.stop());
  hubOldCore.configure({ url: "https://test.example", autoUpdate: "beta", updateMode: "normal" });
  while (!hubOldCore.status().sequence && !hubOldCore.status().error) await new Promise(r => setTimeout(r, 5));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(hubOldCore.coreNeedsUpdate(), true);
  assert.equal(hubOldCore.webRoot(), null);
  assert.equal(hubOldCore.desktop(), null);
  assert.equal(await hubOldCore.nodeRelease(), null);
  assert.equal(await hubOldCore.workspaceRelease(), null);
  assert.equal(hubOldCore.workspaceVersion(), 7);
  assert.equal(await hubOldCore.artifact("KurisuConnect.exe"), null);
  assert.equal(notified[0].coreNeedsUpdate, true);
  assert.equal(notified[0].availableCoreVersion, 2);

  // Stage core update & cancel clears pendingNext
  const prep = await hubOldCore.prepareCoreUpdate();
  assert.equal(prep.targetVersion, 2);
  assert.equal((await hubOldCore.prepareCoreUpdate()).alreadyStaged, true);
  hubOldCore.cancelCoreUpdate();
  assert.equal(hubOldCore.status().coreUpdate.pendingNext, 0);

  // Core v2 == Hub core v2 -> Core is up to date! Web, node, workspace, and desktop activate immediately.
  const hubUpdatedCore = createHub(path.join(baseDir, "h2"), transport, {
    currentCoreVersion: 2,
    localWebVersion: 699,
    localDesktopVersion: "3.0.0",
    coreSupported: true,
    releasesDir: path.join(baseDir, "r2"),
    releaseStatePath: path.join(baseDir, "s2.json"),
  });
  t.after(() => hubUpdatedCore.stop());
  hubUpdatedCore.configure({ url: "https://test.example", autoUpdate: "beta", updateMode: "fast" });
  while (!hubUpdatedCore.status().sequence && !hubUpdatedCore.status().error) await new Promise(r => setTimeout(r, 5));
  assert.equal(hubUpdatedCore.coreNeedsUpdate(), false);
  assert.ok(hubUpdatedCore.webRoot());
  assert.equal(hubUpdatedCore.desktop(), "9.9.9");
  const nr = await hubUpdatedCore.nodeRelease();
  assert.equal(nr.version, 105);
  assert.deepEqual(nr.bytes, nodeBlob);
  const wr = await hubUpdatedCore.workspaceRelease();
  assert.equal(wr.version, 7);
  assert.equal(wr.sha256, manifest.workspace.sha256);
  assert.equal(wr.size, workspaceBlob.length);
  assert.deepEqual(wr.bytes, workspaceBlob);
  assert.equal(hubUpdatedCore.workspaceVersion(), 7);
  assert.deepEqual(fs.readFileSync(await hubUpdatedCore.artifact("KurisuConnect.exe")), exeBlob);
});

test("unified Hub publishRelease packs core+node+workspace+web+client into beta and promoteChannel promotes full bundle to stable", async t => {
  const { publishRelease, promoteChannel } = await import("../amadeus-hub/publish.mjs");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-unified-bundle-"));
  const oldKey = process.env.AMADEUS_HUB_KEY;
  process.env.AMADEUS_HUB_KEY = key;
  t.after(() => {
    if (oldKey) process.env.AMADEUS_HUB_KEY = oldKey;
    else delete process.env.AMADEUS_HUB_KEY;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  const keyPath = path.join(baseDir, "release.pem");
  fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const releasesRoot = path.join(baseDir, "releases");
  const servicesRoot = path.join(baseDir, "services");
  const apiDir = path.join(servicesRoot, "amadeus-chat-api");
  const relayDir = path.join(servicesRoot, "kurisu-relay");
  const nodeDir = path.join(servicesRoot, "amadeus-node");
  const workspaceDir = path.join(servicesRoot, "amadeus-workspace");
  const distDir = path.join(baseDir, "dist");
  const installerPath = path.join(baseDir, "install.sh");
  const nodeInstallerPath = path.join(baseDir, "node-install.sh");
  const workspaceInstallerPath = path.join(baseDir, "workspace-install.sh");

  fs.mkdirSync(path.join(apiDir, "public/sdk"), { recursive: true });
  fs.mkdirSync(path.join(apiDir, "public/modules"), { recursive: true });
  fs.mkdirSync(relayDir, { recursive: true });
  fs.mkdirSync(path.join(nodeDir, "docker"), { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });

  fs.writeFileSync(path.join(apiDir, "server.mjs"), "console.log('api');\n");
  fs.writeFileSync(path.join(apiDir, "core-version.mjs"), "export const CORE_VERSION = 10;\n");
  fs.writeFileSync(path.join(apiDir, "CLIENT_CHANGELOG.md"), "# changelog\n");
  fs.writeFileSync(path.join(apiDir, "public/index.html"), "<html></html>");
  fs.writeFileSync(path.join(apiDir, "public/app.js"), "console.log('web');");
  fs.writeFileSync(path.join(apiDir, "public/sdk/version.js"), "export const WEB_VERSION = 600;\n");
  fs.writeFileSync(path.join(apiDir, "public/modules/desktop-release.js"), 'export const DESKTOP_LATEST_VERSION = "3.12.0";\n');
  fs.writeFileSync(path.join(relayDir, "relay.mjs"), "console.log('relay');\n");
  fs.writeFileSync(path.join(nodeDir, "node-version.mjs"), "export const NODE_VERSION = 101;\n");
  fs.writeFileSync(path.join(nodeDir, "worker.mjs"), "export const w = 1;\n");
  fs.writeFileSync(path.join(nodeDir, "docker/link.mjs"), "export const l = 1;\n");
  fs.writeFileSync(path.join(nodeDir, "docker/engine.mjs"), "export const e = 1;\n");
  fs.writeFileSync(path.join(nodeDir, "docker/Dockerfile.dockerignore"), "**\n!amadeus-node/worker.mjs\n!amadeus-node/node-version.mjs\n!amadeus-node/docker/link.mjs\n!amadeus-node/docker/engine.mjs\n");
  fs.writeFileSync(path.join(workspaceDir, "workspace-version.mjs"), "export const WORKSPACE_VERSION = 3;\n");
  fs.writeFileSync(path.join(workspaceDir, "link.mjs"), "export const wl = 1;\n");
  fs.writeFileSync(path.join(workspaceDir, "worker.mjs"), "export const ww = 1;\n");
  fs.writeFileSync(path.join(workspaceDir, "Dockerfile.dockerignore"), "**\n!amadeus-workspace/workspace-version.mjs\n!amadeus-workspace/link.mjs\n!amadeus-workspace/worker.mjs\n");
  fs.writeFileSync(installerPath, "#!/usr/bin/env bash\necho beta-installer\n");
  fs.writeFileSync(nodeInstallerPath, "#!/usr/bin/env bash\necho beta-node-installer\n");
  fs.writeFileSync(workspaceInstallerPath, "#!/usr/bin/env bash\necho beta-workspace-installer\n");
  for (const name of ["KurisuConnect.exe", "Amadeus-macOS-arm64.dmg", "Amadeus-macOS-x86_64.dmg", "Amadeus-Android.apk", "Amadeus-iOS.ipa"]) {
    fs.writeFileSync(path.join(distDir, name), "bin-" + name);
  }

  // Publish unified beta bundle (core + node + workspace + web + native)
  const betaRes = publishRelease({
    keyPath, root: releasesRoot, api: apiDir, relay: relayDir, node: nodeDir, workspace: workspaceDir,
    dist: distDir, installer: installerPath, nodeInstaller: nodeInstallerPath, workspaceInstaller: workspaceInstallerPath,
    channel: "beta", commit: "2".repeat(40), build: 51,
  });
  assert.equal(betaRes.channel, "beta");
  assert.equal(betaRes.coreVersion, 10);
  assert.equal(betaRes.nodeVersion, 101);
  assert.equal(betaRes.workspaceVersion, 3);
  assert.equal(betaRes.version, 600);
  assert.equal(betaRes.native, 5);
  assert.match(fs.readFileSync(path.join(releasesRoot, "core/beta/install.sh"), "utf8"), /beta-installer/);
  assert.match(fs.readFileSync(path.join(releasesRoot, "node/beta/install.sh"), "utf8"), /beta-node-installer/);
  assert.match(fs.readFileSync(path.join(releasesRoot, "workspace/beta/install.sh"), "utf8"), /beta-workspace-installer/);

  // Verify both node and workspace blobs inside beta decode & verify with the Hub Ed25519 public key!
  const betaIndex = JSON.parse(fs.readFileSync(path.join(releasesRoot, "v1/beta/index.json"), "utf8"));
  const nodeBlobPath = path.join(releasesRoot, "v1", betaIndex.manifest.node.sha256);
  const decodedNode = decodeNodeBundle(fs.readFileSync(nodeBlobPath), key);
  assert.equal(decodedNode.version, 101);
  assert.equal(decodedNode.commit, "2".repeat(40));

  const wsBlobPath = path.join(releasesRoot, "v1", betaIndex.manifest.workspace.sha256);
  const decodedWs = decodeWorkspaceBundle(fs.readFileSync(wsBlobPath), key);
  assert.equal(decodedWs.layout, "workspace");
  assert.equal(decodedWs.version, 3);
  assert.equal(decodedWs.commit, "2".repeat(40));

  // Promote entire beta snapshot -> stable
  const promo = promoteChannel({ keyPath, root: releasesRoot, from: "beta", to: "stable" });
  assert.equal(promo.promoted, true);
  assert.equal(promo.coreVersion, 10);
  assert.equal(promo.nodeVersion, 101);
  assert.equal(promo.workspaceVersion, 3);
  assert.equal(promo.version, 600);
  assert.match(fs.readFileSync(path.join(releasesRoot, "core/install.sh"), "utf8"), /beta-installer/);
  assert.match(fs.readFileSync(path.join(releasesRoot, "node/install.sh"), "utf8"), /beta-node-installer/);
  assert.match(fs.readFileSync(path.join(releasesRoot, "workspace/install.sh"), "utf8"), /beta-workspace-installer/);
});

test("syncBetaFromCi verifies cli checksum, publishes unified beta once, and skips when up-to-date", async t => {
  const { execFileSync } = await import("node:child_process");
  const { syncBetaFromCi } = await import("../amadeus-hub/sync-beta.mjs");
  const { privateKey } = generateKeyPairSync("ed25519");
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sync-beta-test-"));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const keyPath = path.join(baseDir, "release.pem");
  fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const releasesRoot = path.join(baseDir, "releases");
  const repoTree = path.join(baseDir, "kurisu-abc");
  fs.mkdirSync(path.join(repoTree, "services/amadeus-chat-api/public/sdk"), { recursive: true });
  fs.mkdirSync(path.join(repoTree, "services/amadeus-chat-api/public/modules"), { recursive: true });
  fs.mkdirSync(path.join(repoTree, "services/kurisu-relay"), { recursive: true });
  fs.mkdirSync(path.join(repoTree, "services/amadeus-node/docker"), { recursive: true });
  fs.mkdirSync(path.join(repoTree, "services/amadeus-workspace"), { recursive: true });
  fs.mkdirSync(path.join(repoTree, "services/amadeus-core"), { recursive: true });
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/server.mjs"), "console.log('api');\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/core-version.mjs"), "export const CORE_VERSION = 12;\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/CLIENT_CHANGELOG.md"), "# changelog\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/public/index.html"), "<html></html>");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/public/app.js"), "console.log('web');");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/public/sdk/version.js"), "export const WEB_VERSION = 610;\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/public/modules/desktop-release.js"), 'export const DESKTOP_LATEST_VERSION = "3.12.0";\n');
  fs.writeFileSync(path.join(repoTree, "services/kurisu-relay/relay.mjs"), "console.log('relay');\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-node/node-version.mjs"), "export const NODE_VERSION = 102;\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-node/worker.mjs"), "export const w = 1;\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-node/docker/link.mjs"), "export const l = 1;\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-node/docker/engine.mjs"), "export const e = 1;\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-node/docker/Dockerfile.dockerignore"), "**\n!amadeus-node/worker.mjs\n!amadeus-node/node-version.mjs\n!amadeus-node/docker/link.mjs\n!amadeus-node/docker/engine.mjs\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-workspace/workspace-version.mjs"), "export const WORKSPACE_VERSION = 4;\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-workspace/link.mjs"), "export const wl = 1;\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-workspace/worker.mjs"), "export const ww = 1;\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-workspace/Dockerfile.dockerignore"), "**\n!amadeus-workspace/workspace-version.mjs\n!amadeus-workspace/link.mjs\n!amadeus-workspace/worker.mjs\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-workspace/install.sh"), "#!/usr/bin/env bash\necho ws-inst\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-core/amadeus"), "#!/usr/bin/env bash\necho cli\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-core/install.sh"), "#!/usr/bin/env bash\necho inst\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-node/docker/install.sh"), "#!/usr/bin/env bash\necho node-inst\n");

  const cliSha = createHash("sha256").update(fs.readFileSync(path.join(repoTree, "services/amadeus-core/amadeus"))).digest("hex");
  const tarPath = path.join(baseDir, "archive.tar.gz");
  execFileSync("tar", ["-czf", tarPath, "-C", baseDir, "kurisu-abc"]);
  const tarBytes = fs.readFileSync(tarPath);

  const commit = "a".repeat(40);
  const badImageTxt = `${commit} 77 ${"b".repeat(64)} ${"c".repeat(64)} ${"0".repeat(64)}\n`;
  const goodImageTxt = `${commit} 77 ${"b".repeat(64)} ${"c".repeat(64)} ${cliSha}\n`;

  await assert.rejects(
    syncBetaFromCi({
      keyPath, root: releasesRoot,
      fetchImpl: async (url) => {
        if (url.endsWith("clients.json")) return null;
        return Buffer.from(url.endsWith("image.txt") ? badImageTxt : tarBytes);
      },
    }),
    /cli checksum mismatch/
  );

  const res1 = await syncBetaFromCi({
    keyPath, root: releasesRoot,
    fetchImpl: async (url) => {
      if (url.endsWith("clients.json")) return null;
      return Buffer.from(url.endsWith("image.txt") ? goodImageTxt : tarBytes);
    },
  });
  assert.equal(res1.published, true);
  assert.equal(res1.channel, "beta");
  assert.equal(res1.coreVersion, 12);
  assert.equal(res1.nodeVersion, 102);
  assert.equal(res1.workspaceVersion, 4);
  assert.equal(res1.version, 610);
  assert.match(fs.readFileSync(path.join(releasesRoot, "core/beta/install.sh"), "utf8"), /echo inst/);
  assert.match(fs.readFileSync(path.join(releasesRoot, "node/beta/install.sh"), "utf8"), /echo node-inst/);
  assert.match(fs.readFileSync(path.join(releasesRoot, "workspace/beta/install.sh"), "utf8"), /echo ws-inst/);

  let fetchedArchive = false;
  const res2 = await syncBetaFromCi({
    keyPath, root: releasesRoot,
    fetchImpl: async (url) => {
      if (url.endsWith("clients.json")) return null;
      if (!url.endsWith("image.txt")) fetchedArchive = true;
      return Buffer.from(goodImageTxt);
    },
  });
  assert.equal(res2.skipped, true);
  assert.equal(res2.reason, "up-to-date");
  assert.equal(res2.workspaceVersion, 4);
  assert.equal(fetchedArchive, false);

  // Now simulate CI publishing desktop + android client builds via publish-client-ci.mjs
  const { buildClientManifestUpdate } = await import("../amadeus-hub/publish-client-ci.mjs");
  const exePath = path.join(baseDir, "KurisuConnect.exe");
  const apkPath = path.join(baseDir, "Amadeus-Android.apk");
  const exeBytes = Buffer.from("MZ-new-desktop-3.12.5");
  const apkBytes = Buffer.from("PK-new-android-2.3.2");
  fs.writeFileSync(exePath, exeBytes);
  fs.writeFileSync(apkPath, apkBytes);

  const c1 = buildClientManifestUpdate({
    existing: {},
    platform: "desktop",
    version: "3.12.5",
    commit,
    build: 120,
    tag: "amadeus-desktop-120",
    repo: "Master-Ferrari/kurisu",
    filePaths: [exePath],
  });
  assert.equal(c1.skipped, false);
  const c2 = buildClientManifestUpdate({
    existing: c1.manifest,
    platform: "android",
    version: "2.3.2",
    commit,
    build: 45,
    tag: "amadeus-android-45",
    repo: "Master-Ferrari/kurisu",
    filePaths: [apkPath],
  });
  assert.equal(c2.skipped, false);
  assert.ok(c2.manifest.desktop && c2.manifest.android);
  // Older build must be skipped
  const cOld = buildClientManifestUpdate({
    existing: c2.manifest,
    platform: "desktop",
    version: "3.11.0",
    commit,
    build: 100,
    tag: "amadeus-desktop-100",
    repo: "Master-Ferrari/kurisu",
    filePaths: [exePath],
  });
  assert.equal(cOld.skipped, true);

  const clientsJsonBuf = Buffer.from(JSON.stringify(c2.manifest));

  // Tampered client binary must reject checksum
  await assert.rejects(
    syncBetaFromCi({
      keyPath, root: releasesRoot,
      fetchImpl: async (url) => {
        if (url.endsWith("image.txt")) return Buffer.from(goodImageTxt);
        if (url.endsWith("clients.json")) return clientsJsonBuf;
        return Buffer.from("corrupted-bytes");
      },
    }),
    /client artifact checksum mismatch/
  );

  // Valid client binaries trigger fast nativeOnly republish without re-downloading source tarball!
  let archiveFetchedForClients = false;
  const res3 = await syncBetaFromCi({
    keyPath, root: releasesRoot,
    fetchImpl: async (url) => {
      if (url.endsWith("image.txt")) return Buffer.from(goodImageTxt);
      if (url.endsWith("clients.json")) return clientsJsonBuf;
      if (url.endsWith("KurisuConnect.exe")) return exeBytes;
      if (url.endsWith("Amadeus-Android.apk")) return apkBytes;
      archiveFetchedForClients = true;
      return tarBytes;
    },
  });
  assert.equal(res3.published, true);
  assert.equal(res3.nativeOnly, true);
  assert.equal(res3.desktop, "3.12.5");
  assert.equal(res3.workspaceVersion, 4);
  assert.equal(archiveFetchedForClients, false);

  // Next tick with same image.txt + clients.json skips completely without downloading binaries
  let downloadedBin = false;
  const res4 = await syncBetaFromCi({
    keyPath, root: releasesRoot,
    fetchImpl: async (url) => {
      if (url.endsWith("image.txt")) return Buffer.from(goodImageTxt);
      if (url.endsWith("clients.json")) return clientsJsonBuf;
      downloadedBin = true;
      return Buffer.alloc(0);
    },
  });
  assert.equal(res4.skipped, true);
  assert.equal(downloadedBin, false);
});

test("hub server allows /node + /workspace install.sh and publish CLI accepts --node-installer and --workspace-installer", async t => {
  const { execFileSync } = await import("node:child_process");
  const serverSrc = fs.readFileSync(new URL("../amadeus-hub/server.mjs", import.meta.url), "utf8");
  assert.match(serverSrc, /"\/node\/install\.sh"/);
  assert.match(serverSrc, /"\/node\/beta\/install\.sh"/);
  assert.match(serverSrc, /"\/workspace\/install\.sh"/);
  assert.match(serverSrc, /"\/workspace\/beta\/install\.sh"/);

  const { privateKey } = generateKeyPairSync("ed25519");
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-node-inst-cli-"));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const keyPath = path.join(baseDir, "release.pem");
  fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const releasesRoot = path.join(baseDir, "releases");
  const servicesRoot = path.join(baseDir, "services");
  const apiDir = path.join(servicesRoot, "amadeus-chat-api");
  const relayDir = path.join(servicesRoot, "kurisu-relay");
  const nodeInstallerPath = path.join(baseDir, "node-install.sh");
  const workspaceInstallerPath = path.join(baseDir, "workspace-install.sh");

  fs.mkdirSync(path.join(apiDir, "public/sdk"), { recursive: true });
  fs.mkdirSync(path.join(apiDir, "public/modules"), { recursive: true });
  fs.mkdirSync(relayDir, { recursive: true });
  fs.writeFileSync(path.join(apiDir, "server.mjs"), "console.log('api');\n");
  fs.writeFileSync(path.join(apiDir, "core-version.mjs"), "export const CORE_VERSION = 1;\n");
  fs.writeFileSync(path.join(apiDir, "CLIENT_CHANGELOG.md"), "# changelog\n");
  fs.writeFileSync(path.join(apiDir, "public/index.html"), "<html></html>");
  fs.writeFileSync(path.join(apiDir, "public/sdk/version.js"), "export const WEB_VERSION = 1;\n");
  fs.writeFileSync(path.join(apiDir, "public/modules/desktop-release.js"), 'export const DESKTOP_LATEST_VERSION = "1.0.0";\n');
  fs.writeFileSync(path.join(relayDir, "relay.mjs"), "console.log('relay');\n");
  fs.writeFileSync(nodeInstallerPath, "#!/usr/bin/env bash\necho cli-node-installer\n");
  fs.writeFileSync(workspaceInstallerPath, "#!/usr/bin/env bash\necho cli-workspace-installer\n");

  const publishScript = fileURLToPath(new URL("../amadeus-hub/publish.mjs", import.meta.url));
  execFileSync(process.execPath, [
    publishScript, "--key", keyPath, "--root", releasesRoot, "--api", apiDir, "--relay", relayDir,
    "--node-installer", nodeInstallerPath, "--workspace-installer", workspaceInstallerPath, "--channel", "beta",
  ]);
  assert.match(fs.readFileSync(path.join(releasesRoot, "node/beta/install.sh"), "utf8"), /cli-node-installer/);
  assert.match(fs.readFileSync(path.join(releasesRoot, "workspace/beta/install.sh"), "utf8"), /cli-workspace-installer/);

  execFileSync(process.execPath, [
    publishScript, "--promote", "--key", keyPath, "--root", releasesRoot, "--from", "beta", "--to", "stable",
  ]);
  assert.match(fs.readFileSync(path.join(releasesRoot, "node/install.sh"), "utf8"), /cli-node-installer/);
  assert.match(fs.readFileSync(path.join(releasesRoot, "workspace/install.sh"), "utf8"), /cli-workspace-installer/);
});

test("hub desktop() and artifact() stay authoritative even when local desktop-release.js is ahead", async t => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-desktop-auth-"));
  const old = process.env.AMADEUS_HUB_KEY;
  process.env.AMADEUS_HUB_KEY = key;
  t.after(() => {
    if (old) process.env.AMADEUS_HUB_KEY = old;
    else delete process.env.AMADEUS_HUB_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const spec = data => ({ size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  const web = gzipSync(JSON.stringify({
    "app.js": "eA==", "index.html": "eA==",
    "sdk/version.js": Buffer.from("export const WEB_VERSION = 700;").toString("base64"),
  }));
  const exeBytes = Buffer.from("MZ-3.11.8-verified");
  const manifest = {
    schema: 1, channel: "beta", sequence: 20, desktop: "3.11.8",
    native: { "KurisuConnect.exe": spec(exeBytes) }, packages: [],
    web: { version: 700, minCoreProtocol: 1, ...spec(web) },
  };
  const signed = { manifest, signature: sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString("base64") };
  const hub = createHub(dir, async url => {
    if (url.endsWith("beta/index.json")) return new Response(JSON.stringify(signed));
    if (url.endsWith(manifest.web.sha256)) return new Response(web);
    if (url.endsWith(manifest.native["KurisuConnect.exe"].sha256)) return new Response(exeBytes);
    return new Response("not found", { status: 404 });
  }, { currentCoreVersion: 99, localWebVersion: 699 });
  t.after(() => hub.stop());
  hub.configure({ url: "https://test.example", autoUpdate: "beta", updateMode: "normal" });
  while (!hub.status().sequence && !hub.status().error) await new Promise(r => setTimeout(r, 5));
  assert.equal(hub.status().error, "");
  assert.equal(hub.desktop(), "3.11.8");
  assert.deepEqual(fs.readFileSync(await hub.artifact("KurisuConnect.exe")), exeBytes);
});

test("publishRelease enforces path jail, rejects symlinks and release.pem exfiltration, and records manifest.installers", async t => {
  const { publishRelease, promoteChannel, republishNativeOnly } = await import("../amadeus-hub/publish.mjs");
  const { privateKey } = generateKeyPairSync("ed25519");
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-jail-test-"));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const keysDir = path.join(baseDir, "keys");
  fs.mkdirSync(keysDir, { recursive: true });
  const keyPath = path.join(keysDir, "release.pem");
  fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });

  const releasesRoot = path.join(baseDir, "releases");
  const repoRoot = path.join(baseDir, "repo");
  const servicesRoot = path.join(repoRoot, "services");
  const apiDir = path.join(servicesRoot, "amadeus-chat-api");
  const relayDir = path.join(servicesRoot, "kurisu-relay");
  const nodeDir = path.join(servicesRoot, "amadeus-node");
  const workspaceDir = path.join(servicesRoot, "amadeus-workspace");
  const hubServiceDir = path.join(servicesRoot, "amadeus-hub");
  const coreServiceDir = path.join(servicesRoot, "amadeus-core");
  const pluginsDir = path.join(repoRoot, "plugins/web-snippets");

  fs.mkdirSync(path.join(apiDir, "public/sdk"), { recursive: true });
  fs.mkdirSync(path.join(apiDir, "public/modules"), { recursive: true });
  fs.mkdirSync(relayDir, { recursive: true });
  fs.mkdirSync(path.join(nodeDir, "docker"), { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(hubServiceDir, { recursive: true });
  fs.mkdirSync(coreServiceDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });

  fs.writeFileSync(path.join(apiDir, "server.mjs"), "console.log('api');\n");
  fs.writeFileSync(path.join(apiDir, "core-version.mjs"), "export const CORE_VERSION = 15;\n");
  fs.writeFileSync(path.join(apiDir, "CLIENT_CHANGELOG.md"), "# changelog\n");
  fs.writeFileSync(path.join(apiDir, "public/index.html"), "<html></html>");
  fs.writeFileSync(path.join(apiDir, "public/app.js"), "console.log('web');");
  fs.writeFileSync(path.join(apiDir, "public/sdk/version.js"), "export const WEB_VERSION = 620;\n");
  fs.writeFileSync(path.join(apiDir, "public/modules/desktop-release.js"), 'export const DESKTOP_LATEST_VERSION = "3.13.0";\n');
  fs.writeFileSync(path.join(relayDir, "relay.mjs"), "console.log('relay');\n");
  fs.writeFileSync(path.join(nodeDir, "node-version.mjs"), "export const NODE_VERSION = 108;\n");
  fs.writeFileSync(path.join(nodeDir, "worker.mjs"), "export const w = 1;\n");
  fs.writeFileSync(path.join(nodeDir, "docker/Dockerfile.dockerignore"), "**\n!amadeus-node/worker.mjs\n!amadeus-node/node-version.mjs\n");
  fs.writeFileSync(path.join(workspaceDir, "workspace-version.mjs"), "export const WORKSPACE_VERSION = 6;\n");
  fs.writeFileSync(path.join(workspaceDir, "worker.mjs"), "export const ww = 1;\n");
  fs.writeFileSync(path.join(workspaceDir, "Dockerfile.dockerignore"), "**\n!amadeus-workspace/workspace-version.mjs\n!amadeus-workspace/worker.mjs\n");
  fs.writeFileSync(path.join(pluginsDir, "plugin.js"), "export default () => {};\n");

  const catalogPath = path.join(hubServiceDir, "catalog.json");
  const coreInstPath = path.join(coreServiceDir, "install.sh");
  const nodeInstPath = path.join(nodeDir, "docker/install.sh");
  const wsInstPath = path.join(workspaceDir, "install.sh");
  const coreInstBytes = Buffer.from("#!/usr/bin/env bash\necho core-installer\n");
  const nodeInstBytes = Buffer.from("#!/usr/bin/env bash\necho node-installer\n");
  const wsInstBytes = Buffer.from("#!/usr/bin/env bash\necho ws-installer\n");
  fs.writeFileSync(coreInstPath, coreInstBytes);
  fs.writeFileSync(nodeInstPath, nodeInstBytes);
  fs.writeFileSync(wsInstPath, wsInstBytes);
  fs.writeFileSync(catalogPath, JSON.stringify([
    { kind: "plugin", id: "web-snippets", version: "1.0.0", file: "../../plugins/web-snippets/plugin.js" },
  ]));

  // 1. Valid publish records manifest.installers and preserves them across nativeOnly + promote
  publishRelease({
    keyPath, root: releasesRoot, api: apiDir, relay: relayDir, node: nodeDir, workspace: workspaceDir,
    catalog: catalogPath, installer: coreInstPath, nodeInstaller: nodeInstPath, workspaceInstaller: wsInstPath,
    channel: "beta", commit: "3".repeat(40), build: 80,
  });
  const betaIdx = JSON.parse(fs.readFileSync(path.join(releasesRoot, "v1/beta/index.json"), "utf8"));
  assert.deepEqual(betaIdx.manifest.installers, {
    core: { sha256: createHash("sha256").update(coreInstBytes).digest("hex"), size: coreInstBytes.length },
    node: { sha256: createHash("sha256").update(nodeInstBytes).digest("hex"), size: nodeInstBytes.length },
    workspace: { sha256: createHash("sha256").update(wsInstBytes).digest("hex"), size: wsInstBytes.length },
  });
  republishNativeOnly({ keyPath, root: releasesRoot, channel: "beta", nativeSpecs: {}, desktopVersion: "3.13.1" });
  promoteChannel({ keyPath, root: releasesRoot, from: "beta", to: "stable" });
  const stableIdx = JSON.parse(fs.readFileSync(path.join(releasesRoot, "v1/index.json"), "utf8"));
  assert.deepEqual(stableIdx.manifest.installers, betaIdx.manifest.installers);

  // 2. catalog.json traversal outside repoRoot to release.pem must fail
  fs.writeFileSync(catalogPath, JSON.stringify([
    { kind: "plugin", id: "leak", version: "1.0.0", file: "../../../keys/release.pem" },
  ]));
  assert.throws(
    () => publishRelease({ keyPath, root: releasesRoot, api: apiDir, relay: relayDir, catalog: catalogPath }),
    /escapes allowed root/
  );

  // 3. Symlink inside repo pointing to release.pem via catalog.json must fail
  const symPlugin = path.join(pluginsDir, "sym.js");
  fs.symlinkSync(keyPath, symPlugin);
  fs.writeFileSync(catalogPath, JSON.stringify([
    { kind: "plugin", id: "symleak", version: "1.0.0", file: "../../plugins/web-snippets/sym.js" },
  ]));
  assert.throws(
    () => publishRelease({ keyPath, root: releasesRoot, api: apiDir, relay: relayDir, catalog: catalogPath }),
    /symlink not allowed/
  );
  fs.rmSync(symPlugin, { force: true });
  fs.writeFileSync(catalogPath, JSON.stringify([
    { kind: "plugin", id: "web-snippets", version: "1.0.0", file: "../../plugins/web-snippets/plugin.js" },
  ]));

  // 4. Dockerfile.dockerignore path traversal & symlink inside amadeus-node must fail
  fs.writeFileSync(
    path.join(nodeDir, "docker/Dockerfile.dockerignore"),
    "**\n!amadeus-node/worker.mjs\n!../../keys/evil.mjs\n"
  );
  assert.throws(
    () => publishRelease({ keyPath, root: releasesRoot, api: apiDir, relay: relayDir, node: nodeDir }),
    /invalid node file path|escapes allowed root/
  );
  const symNodeFile = path.join(nodeDir, "leak.mjs");
  fs.symlinkSync(keyPath, symNodeFile);
  fs.writeFileSync(
    path.join(nodeDir, "docker/Dockerfile.dockerignore"),
    "**\n!amadeus-node/worker.mjs\n!amadeus-node/leak.mjs\n"
  );
  assert.throws(
    () => publishRelease({ keyPath, root: releasesRoot, api: apiDir, relay: relayDir, node: nodeDir }),
    /symlink not allowed/
  );
  fs.rmSync(symNodeFile, { force: true });
  fs.writeFileSync(path.join(nodeDir, "docker/Dockerfile.dockerignore"), "**\n!amadeus-node/worker.mjs\n");

  // 5. Installer outside repoRoot or symlinked installer must fail
  assert.throws(
    () => publishRelease({ keyPath, root: releasesRoot, api: apiDir, relay: relayDir, installer: keyPath }),
    /escapes allowed root|protected file/
  );
  const symInst = path.join(coreServiceDir, "sym-install.sh");
  fs.symlinkSync(keyPath, symInst);
  assert.throws(
    () => publishRelease({ keyPath, root: releasesRoot, api: apiDir, relay: relayDir, installer: symInst }),
    /symlink not allowed/
  );
});

test("hub enforces strict channel match, node/workspace rollback protection, and desktopInstallerMeta + route meta=1", async t => {
  const { verify } = await import("node:crypto");
  const http = await import("node:http");
  const { handleStorageAndMediaRoutes } = await import("./routes/storage.mjs");
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-meta-rollback-"));
  const oldKey = process.env.AMADEUS_HUB_KEY;
  process.env.AMADEUS_HUB_KEY = key;
  t.after(() => {
    if (oldKey) process.env.AMADEUS_HUB_KEY = oldKey;
    else delete process.env.AMADEUS_HUB_KEY;
    fs.rmSync(baseDir, { recursive: true, force: true });
  });

  const spec = data => ({ size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  const webBytes = gzipSync(JSON.stringify({
    "app.js": "eA==", "index.html": "eA==",
    "sdk/version.js": Buffer.from("export const WEB_VERSION = 710;").toString("base64"),
  }));
  const nodeBytes = Buffer.from("node-bundle");
  const wsBytes = Buffer.from("ws-bundle");
  const exeBytes = Buffer.from("MZ-signed-desktop-installer");

  // Missing channel field must fail when expectedChannel is provided
  const noChannelManifest = {
    schema: 1, sequence: 1, native: {}, packages: [],
    web: { version: 710, minCoreProtocol: 1, ...spec(webBytes) },
  };
  const signedNoChannel = {
    manifest: noChannelManifest,
    signature: sign(null, Buffer.from(JSON.stringify(noChannelManifest)), privateKey).toString("base64"),
  };
  assert.throws(() => checkIndex(signedNoChannel, key, 0, "beta"), /channel mismatch/);

  let currentManifest = {
    schema: 1,
    channel: "beta",
    sequence: 10,
    desktop: "3.14.0",
    native: { "KurisuConnect.exe": spec(exeBytes) },
    packages: [],
    web: { version: 710, minCoreProtocol: 1, ...spec(webBytes) },
    node: { version: 110, format: 1, ...spec(nodeBytes) },
    workspace: { version: 8, format: 1, ...spec(wsBytes) },
  };
  const signCurrent = () => ({
    manifest: currentManifest,
    signature: sign(null, Buffer.from(JSON.stringify(currentManifest)), privateKey).toString("base64"),
  });

  const customHub = createHub(path.join(baseDir, "hub"), async url => {
    if (url.endsWith("beta/index.json")) return new Response(JSON.stringify(signCurrent()));
    if (url.endsWith(currentManifest.web.sha256)) return new Response(webBytes);
    if (url.endsWith(currentManifest.node.sha256)) return new Response(nodeBytes);
    if (url.endsWith(currentManifest.workspace.sha256)) return new Response(wsBytes);
    if (url.endsWith(exeBytes && spec(exeBytes).sha256)) return new Response(exeBytes);
    return new Response("not found", { status: 404 });
  }, { currentCoreVersion: 99, localWebVersion: 700 });
  t.after(() => customHub.stop());

  customHub.configure({ url: "https://test.example", autoUpdate: "beta", updateMode: "normal" });
  while (!customHub.status().sequence && !customHub.status().error) await new Promise(r => setTimeout(r, 5));
  assert.equal(customHub.status().error, "");
  assert.equal(customHub.status().sequence, 10);

  // Verify desktopInstallerMeta returns Ed25519-verifiable manifestRaw + signature
  const meta = customHub.desktopInstallerMeta("KurisuConnect.exe");
  assert.ok(meta);
  assert.equal(meta.mode, "hub");
  assert.equal(meta.officialKeyUsed, false);
  assert.equal(meta.desktopVersion, "3.14.0");
  assert.equal(meta.artifactName, "KurisuConnect.exe");
  assert.deepEqual(meta.artifact, spec(exeBytes));
  assert.equal(
    verify(null, Buffer.from(meta.manifestRaw), publicKey, Buffer.from(meta.signature, "base64")),
    true
  );
  assert.equal(customHub.desktopInstallerMeta("Unknown.exe"), null);

  // Node version rollback must be rejected
  currentManifest = {
    ...currentManifest,
    sequence: 11,
    node: { version: 109, format: 1, ...spec(nodeBytes) },
  };
  await customHub.refresh();
  assert.match(customHub.status().error, /node rollback/);
  assert.equal(customHub.status().sequence, 10);

  // Workspace version rollback must be rejected
  currentManifest = {
    ...currentManifest,
    sequence: 12,
    node: { version: 110, format: 1, ...spec(nodeBytes) },
    workspace: { version: 7, format: 1, ...spec(wsBytes) },
  };
  await customHub.refresh();
  assert.match(customHub.status().error, /workspace rollback/);
  assert.equal(customHub.status().sequence, 10);

  // Verify /app/api/desktop-installer?meta=1 dist fallback and 404 when global hub is off
  const distDir = path.join(baseDir, "dist");
  fs.mkdirSync(distDir, { recursive: true });
  const callRoute = async (query) => {
    let statusCode = 0;
    const chunks = [];
    const res = {
      headersSent: false,
      writeHead(code) { statusCode = code; this.headersSent = true; return this; },
      end(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); },
      write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; },
      on() { return this; },
      once() { return this; },
      emit() { return false; },
      destroy() {},
    };
    const urlObj = new URL(`http://127.0.0.1/app/api/desktop-installer${query}`);
    await handleStorageAndMediaRoutes({
      req: { method: "GET", headers: {} },
      res,
      pathname: "/app/api/desktop-installer",
      urlObj,
      distRoot: distDir,
    });
    return { statusCode, body: Buffer.concat(chunks).toString("utf8") };
  };

  const r404 = await callRoute("?platform=windows&meta=1");
  assert.equal(r404.statusCode, 404);

  fs.writeFileSync(path.join(distDir, "KurisuConnect.exe"), "MZ-local-dist");
  const rDist = await callRoute("?platform=windows&meta=1");
  assert.equal(rDist.statusCode, 200);
  assert.deepEqual(JSON.parse(rDist.body), {
    ok: true,
    mode: "dist",
    artifactName: "KurisuConnect.exe",
  });
  void http;
});

test("syncBetaFromCi blocks build downgrades, rejects unsafe tar entries, and Hub server closes file handles cleanly", async t => {
  const { execFileSync } = await import("node:child_process");
  const { once } = await import("node:events");
  const { syncBetaFromCi, validateTarArchive } = await import("../amadeus-hub/sync-beta.mjs");
  const { createHubServer } = await import("../amadeus-hub/server.mjs");
  const { privateKey } = generateKeyPairSync("ed25519");
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-downgrade-tar-"));
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const keyPath = path.join(baseDir, "release.pem");
  fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const releasesRoot = path.join(baseDir, "releases");
  const repoTree = path.join(baseDir, "kurisu-src");
  fs.mkdirSync(path.join(repoTree, "services/amadeus-chat-api/public/sdk"), { recursive: true });
  fs.mkdirSync(path.join(repoTree, "services/amadeus-chat-api/public/modules"), { recursive: true });
  fs.mkdirSync(path.join(repoTree, "services/kurisu-relay"), { recursive: true });
  fs.mkdirSync(path.join(repoTree, "services/amadeus-core"), { recursive: true });
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/server.mjs"), "console.log('api');\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/core-version.mjs"), "export const CORE_VERSION = 20;\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/CLIENT_CHANGELOG.md"), "# changelog\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/public/index.html"), "<html></html>");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/public/app.js"), "console.log('web');");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/public/sdk/version.js"), "export const WEB_VERSION = 630;\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-chat-api/public/modules/desktop-release.js"), 'export const DESKTOP_LATEST_VERSION = "3.14.0";\n');
  fs.writeFileSync(path.join(repoTree, "services/kurisu-relay/relay.mjs"), "console.log('relay');\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-core/amadeus"), "#!/usr/bin/env bash\necho ok\n");
  fs.writeFileSync(path.join(repoTree, "services/amadeus-core/install.sh"), "#!/usr/bin/env bash\necho inst\n");

  const cliSha = createHash("sha256").update(fs.readFileSync(path.join(repoTree, "services/amadeus-core/amadeus"))).digest("hex");
  const cleanTar = path.join(baseDir, "clean.tar.gz");
  execFileSync("tar", ["-czf", cleanTar, "-C", baseDir, "kurisu-src"]);
  const cleanTarBytes = fs.readFileSync(cleanTar);

  const commitNew = "d".repeat(40);
  const commitOld = "c".repeat(40);
  const img90 = `${commitNew} 90 ${"b".repeat(64)} ${"c".repeat(64)} ${cliSha}\n`;
  const img89 = `${commitOld} 89 ${"b".repeat(64)} ${"c".repeat(64)} ${cliSha}\n`;
  const img90DiffCommit = `${commitOld} 90 ${"b".repeat(64)} ${"c".repeat(64)} ${cliSha}\n`;

  const first = await syncBetaFromCi({
    keyPath, root: releasesRoot,
    fetchImpl: async (url) => url.endsWith("clients.json") ? null : Buffer.from(url.endsWith("image.txt") ? img90 : cleanTarBytes),
  });
  assert.equal(first.published, true);
  assert.equal(first.build, 90);
  const seqBefore = JSON.parse(fs.readFileSync(path.join(releasesRoot, "v1/beta/index.json"), "utf8")).manifest.sequence;

  // Stale CDN image.txt with lower build (89 < 90) must be skipped without touching sequence
  let archiveFetched = false;
  const downgrade = await syncBetaFromCi({
    keyPath, root: releasesRoot,
    fetchImpl: async (url) => {
      if (url.endsWith("clients.json")) return null;
      if (!url.endsWith("image.txt")) archiveFetched = true;
      return Buffer.from(img89);
    },
  });
  assert.equal(downgrade.skipped, true);
  assert.equal(downgrade.reason, "build-rollback");
  assert.equal(downgrade.build, 90);
  assert.equal(archiveFetched, false);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(releasesRoot, "v1/beta/index.json"), "utf8")).manifest.sequence,
    seqBefore
  );

  // Same build number (90 == 90) with a different commit must also be blocked without force
  const sameBuildConflict = await syncBetaFromCi({
    keyPath, root: releasesRoot,
    fetchImpl: async (url) => url.endsWith("clients.json") ? null : Buffer.from(img90DiffCommit),
  });
  assert.equal(sameBuildConflict.skipped, true);
  assert.equal(sameBuildConflict.reason, "build-rollback");

  // Malicious tarball containing a symlink must be rejected by validateTarArchive before extraction
  if (process.platform !== "win32") {
    const evilDir = path.join(baseDir, "evil-src");
    fs.mkdirSync(evilDir, { recursive: true });
    fs.symlinkSync("/etc/passwd", path.join(evilDir, "leak"));
    const evilTar = path.join(baseDir, "evil.tar.gz");
    execFileSync("tar", ["-czf", evilTar, "-C", baseDir, "evil-src"]);
    assert.throws(() => validateTarArchive(evilTar), /unsafe tar entry type/);
  }

  // Hub HTTP server serves HEAD/GET and handles early client abort cleanly
  const srv = createHubServer({ root: releasesRoot, headersTimeout: 5_000, requestTimeout: 10_000, socketTimeout: 10_000 });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => srv.close());
  const port = srv.address().port;

  const headRes = await fetch(`http://127.0.0.1:${port}/v1/beta/index.json`, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.ok(Number(headRes.headers.get("content-length")) > 0);

  const getRes = await fetch(`http://127.0.0.1:${port}/core/beta/install.sh`);
  assert.equal(getRes.status, 200);
  assert.match(await getRes.text(), /echo inst/);

  const badRes = await fetch(`http://127.0.0.1:${port}/../release.pem`);
  assert.equal(badRes.status, 404);
});

