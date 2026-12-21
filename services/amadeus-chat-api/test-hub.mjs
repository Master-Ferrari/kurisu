import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHub, checkIndex, checkImageRelease, readImage } from "./hub.mjs";
import { WEB_VERSION } from "./public/sdk/version.js";

test("image metadata, older images and unavailable releases", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "image-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(readImage(dir).commit, null);
  fs.mkdirSync(path.join(dir, "api/public/sdk"), { recursive: true });
  fs.writeFileSync(path.join(dir, "api/core-version.mjs"), "export const CORE_VERSION = 4;");
  fs.writeFileSync(path.join(dir, "api/public/sdk/version.js"), "export const WEB_VERSION = 520;");
  const commit = "a".repeat(40);
  fs.writeFileSync(path.join(dir, "image.json"), JSON.stringify({ commit, build: "44" }));
  assert.deepEqual(readImage(dir), { commit, build: 44, core: 4, web: 520 });
  assert.deepEqual(await checkImageRelease(async () => new Response(commit + " 45 hashes")), { commit, build: 45 });
  assert.equal(await checkImageRelease(async () => new Response("invalid")), null);
  assert.equal(await checkImageRelease(async () => { throw Error("offline"); }), null);
});

test("hub verifies index, blobs, protocol, rollback, cache and disconnection", async t => {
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
  const manifest = { schema: 1, sequence: 5, native: { exe: spec(bytes) }, packages: [],
    web: { version, minCoreProtocol: 1, ...spec(web) } };
  const signed = () => ({ manifest, signature: sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString("base64") });
  const original = signed();
  manifest.web.minCoreProtocol = 2;
  assert.throws(() => checkIndex(original, key), /signature/);
  assert.throws(() => checkIndex(signed(), key), /unsupported/);
  manifest.web.minCoreProtocol = 1;
  assert.throws(() => checkIndex(signed(), key, 6), /stale/);
  let requests = 0, corrupt = true;
  const hub = createHub(dir, async url => {
    requests++;
    return new Response(url.endsWith("index.json") ? JSON.stringify(signed()) :
      url.endsWith(manifest.web.sha256) ? web : corrupt ? Buffer.from("evil") : bytes);
  });
  t.after(() => hub.stop());
  const settings = { enabled: true, url: "https://test.example", web: true, native: true, catalog: true };
  hub.configure(settings);
  while (!hub.status().sequence && !hub.status().error) await new Promise(r => setTimeout(r, 5));
  assert.equal(hub.status().error, "");
  assert.ok(hub.webRoot());
  assert.equal(hub.status().coreUpdate.webVersion, version);
  await assert.rejects(hub.artifact("exe"), /checksum/);
  corrupt = false;
  assert.deepEqual(fs.readFileSync(await hub.artifact("exe")), bytes);
  const before = requests;
  await hub.artifact("exe");
  hub.configure({ ...settings, enabled: false });
  await hub.refresh();
  assert.equal(await hub.artifact("exe"), null);
  assert.equal(requests, before);
});

test("hub detects core updates, notifies once, and stages signed core bundle", async t => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-core-test-"));
  const hubDir = path.join(baseDir, "hub");
  const releasesDir = path.join(baseDir, "core-releases");
  const statePath = path.join(baseDir, "core-release.json");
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
    "sdk/version.js": Buffer.from("export const WEB_VERSION = " + WEB_VERSION + ";").toString("base64"),
  }));
  const coreBlob = gzipSync(JSON.stringify({
    "api/server.mjs": Buffer.from("console.log('ok');\n").toString("base64"),
    "api/core-version.mjs": Buffer.from("export const CORE_VERSION = 2;\n").toString("base64"),
    "relay/relay.mjs": Buffer.from("console.log('relay');\n").toString("base64"),
  }));
  const manifest = {
    schema: 1, sequence: 10, native: {}, packages: [],
    web: { version: WEB_VERSION, minCoreProtocol: 1, ...spec(web) },
    core: { version: 2, minContainerProtocol: 1, ...spec(coreBlob) },
  };
  const signed = () => ({ manifest, signature: sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString("base64") });
  const notified = [];
  const hub = createHub(hubDir, async url => new Response(
    url.endsWith("index.json") ? JSON.stringify(signed()) :
      url.endsWith(manifest.core.sha256) ? coreBlob : web
  ), {
    currentCoreVersion: 1,
    coreSupported: true,
    releasesDir,
    releaseStatePath: statePath,
    onCoreUpdateAvailable: async info => { notified.push(info); return true; },
  });
  t.after(() => hub.stop());
  hub.configure({ enabled: true, url: "https://test.example", web: true, core: true, native: true, catalog: true });
  while (!hub.status().sequence && !hub.status().error) await new Promise(r => setTimeout(r, 5));
  await new Promise(r => setTimeout(r, 20));
  assert.equal(hub.status().error, "");
  assert.equal(hub.status().coreUpdate.availableVersion, 2);
  assert.equal(notified.length, 1);
  assert.deepEqual(notified[0], { currentVersion: 1, availableVersion: 2, autoCore: false, alreadyNotified: false });

  // Second refresh must NOT re-notify for the same version when autoCore is false.
  await hub.refresh();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(notified.length, 1);

  // Prepare core update stages extracted files and writes next=2.
  const prep = await hub.prepareCoreUpdate();
  assert.deepEqual(prep, { ok: true, currentVersion: 1, targetVersion: 2 });
  assert.ok(fs.existsSync(path.join(releasesDir, "v2/api/server.mjs")));
  assert.ok(fs.existsSync(path.join(releasesDir, "v2/relay/relay.mjs")));
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert.equal(state.next, 2);
  assert.equal(state.notifiedVersion, 2);
});

test("hub does not override newer local desktop release or native installer with stale hub manifest", async t => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-desktop-stale-"));
  const old = process.env.AMADEUS_HUB_KEY;
  process.env.AMADEUS_HUB_KEY = key;
  t.after(() => {
    if (old) process.env.AMADEUS_HUB_KEY = old;
    else delete process.env.AMADEUS_HUB_KEY;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const exeBytes = Buffer.from("MZ-old-installer");
  const pkgBytes = Buffer.from("plugin-bundle");
  const spec = data => ({ size: data.length, sha256: createHash("sha256").update(data).digest("hex") });
  const web = gzipSync(JSON.stringify({
    "app.js": "eA==", "index.html": "eA==",
    "sdk/version.js": Buffer.from("export const WEB_VERSION = 511;").toString("base64"),
  }));
  const pkgSpec = spec(pkgBytes);
  const manifest = {
    schema: 1,
    sequence: 100,
    desktop: "3.10.8",
    native: { "KurisuConnect.exe": spec(exeBytes) },
    packages: [{ kind: "plugin", id: "demo", version: "1", ...pkgSpec }],
    web: { version: 511, minCoreProtocol: 1, ...spec(web) },
  };
  const signed = () => ({ manifest, signature: sign(null, Buffer.from(JSON.stringify(manifest)), privateKey).toString("base64") });
  const transport = async url => new Response(
    url.endsWith("index.json") ? JSON.stringify(signed()) :
      url.endsWith(pkgSpec.sha256) ? pkgBytes :
      url.endsWith(manifest.native["KurisuConnect.exe"].sha256) ? exeBytes : web
  );

  // Local desktop 3.11.8 is newer than Hub 3.10.8 -> Hub must not downgrade version or native installer.
  const staleHub = createHub(dir, transport, { localDesktopVersion: "3.11.8", localWebVersion: 514 });
  t.after(() => staleHub.stop());
  staleHub.configure({ enabled: true, url: "https://test.example", web: true, native: true, catalog: true });
  while (!staleHub.status().sequence && !staleHub.status().error) await new Promise(r => setTimeout(r, 5));
  assert.equal(staleHub.status().error, "");
  assert.equal(staleHub.webRoot(), null);
  assert.equal(staleHub.desktop(), null);
  assert.equal(await staleHub.artifact("KurisuConnect.exe"), null);
  // Catalog packages by sha256 remain available even when desktop manifest is behind local.
  assert.deepEqual(fs.readFileSync(await staleHub.artifact(pkgSpec.sha256)), pkgBytes);

  // When local desktop matches or is older than Hub 3.10.8 -> Hub serves desktop version and installer.
  const equalDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-desktop-eq-"));
  t.after(() => fs.rmSync(equalDir, { recursive: true, force: true }));
  const currentHub = createHub(equalDir, transport, { localDesktopVersion: "3.10.8", localWebVersion: 511 });
  t.after(() => currentHub.stop());
  currentHub.configure({ enabled: true, url: "https://test.example", web: true, native: true, catalog: true });
  while (!currentHub.status().sequence && !currentHub.status().error) await new Promise(r => setTimeout(r, 5));
  assert.equal(currentHub.desktop(), "3.10.8");
  assert.deepEqual(fs.readFileSync(await currentHub.artifact("KurisuConnect.exe")), exeBytes);
});
