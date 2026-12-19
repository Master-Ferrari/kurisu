import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  MAX_PLUGIN_CODE_BYTES,
  createPluginsRegistry,
  validatePluginAssetPath,
} from "./plugins-registry.mjs";
import { pluginMedia, sharedPluginMedia } from "./plugin-media.mjs";
import { parsePluginManifest } from "./public/modules/plugin-manifest.js";
import { pluginServices } from "./public/modules/plugin-services.js";
import { BUILTIN_AMADEUS_BINDING_ID, resolveExecutionWorkspace } from "./sandbox.mjs";
import { createChatApiServer } from "./server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INTERNAL_KEY = "m".repeat(48);
const ADMIN_OWNER = "332387588";
const USER_A = "187882872";
const USER_B = "294817263";
const SAMPLE_AGENTS_MD =
  "# Медиа-плагин\n\nМотивация: тест 5 МиБ JS, filePath, статических ассетов и рантайм-медиа.\nАрхитектура: самодостаточный ES-модуль.";
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);

function makeTempDir(prefix = "amadeus-plugin-media-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeOpenClawConfig() {
  return {
    bindings: [
      {
        type: "route",
        agentId: "admin",
        match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: ADMIN_OWNER } },
      },
      {
        type: "route",
        agentId: "main",
        match: { channel: "telegram", accountId: "default" },
      },
    ],
    commands: { allowFrom: { telegram: [ADMIN_OWNER, USER_A, USER_B] } },
    channels: {
      telegram: {
        allowFrom: [ADMIN_OWNER, USER_A, USER_B],
        accounts: { default: { botToken: "", allowFrom: [ADMIN_OWNER, USER_A, USER_B] } },
      },
    },
  };
}

function callAmadeusMcp(mcpSpec, requests) {
  return new Promise((resolve, reject) => {
    const proc = spawn(mcpSpec.command, mcpSpec.args, {
      env: { ...process.env, ...mcpSpec.envMap },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    proc.stdout.setEncoding("utf8").on("data", (c) => (out += c));
    proc.stderr.setEncoding("utf8").on("data", (c) => (err += c));
    proc.once("error", reject);
    proc.once("close", (code) => {
      if (code !== 0) return reject(new Error(`MCP exit ${code}: ${err}`));
      const lines = out
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      resolve(lines);
    });
    for (const r of requests) proc.stdin.write(JSON.stringify(r) + "\n");
    proc.stdin.end();
  });
}

test("plugin JS code limit is 5 MiB and rejects files exceeding 5 MiB", () => {
  assert.equal(MAX_PLUGIN_CODE_BYTES, 5 * 1024 * 1024);
  const reg = createPluginsRegistry();
  const largeCode = `// big plugin\nexport default () => "${"a".repeat(1.5 * 1024 * 1024)}";`;
  const draft = reg.saveDraft({
    id: "big-js",
    name: "большой плагин",
    code: largeCode,
    agentsMd: SAMPLE_AGENTS_MD,
    owner: USER_A,
    authorName: "@usera",
  });
  assert.equal(draft.plugin.id, "big-js");

  const published = reg.publish({
    id: "big-js",
    name: "большой плагин",
    code: largeCode,
    agentsMd: SAMPLE_AGENTS_MD,
    owner: USER_A,
    authorName: "@usera",
  });
  assert.equal(published.plugin.id, "big-js");

  const tooBigCode = `export default () => "${"x".repeat(5 * 1024 * 1024 + 64)}";`;
  assert.throws(
    () =>
      reg.saveDraft({
        id: "too-big",
        name: "слишком большой",
        code: tooBigCode,
        agentsMd: SAMPLE_AGENTS_MD,
        owner: USER_A,
        authorName: "@usera",
      }),
    { status: 400, message: /5 МиБ/ }
  );
});

test("validatePluginAssetPath accepts nested POSIX paths and rejects traversal", () => {
  assert.deepEqual(validatePluginAssetPath("sprites/hero_1.png"), { ok: true, path: "sprites/hero_1.png" });
  assert.deepEqual(validatePluginAssetPath("/audio/sfx/click.mp3"), { ok: true, path: "audio/sfx/click.mp3" });
  for (const bad of ["", "../secret.txt", "a/../b.png", "a/b/", "a/b\0c.png", "a/b/c/d/e/f/g/h/i.png", ".hidden"]) {
    assert.equal(validatePluginAssetPath(bad).ok, false, `expected invalid: ${bad}`);
  }
});

test("plugin manifest parses and infers media.local, media.cloud, media.shared permissions", () => {
  const explicit = parsePluginManifest(
    "// @amadeus isolated\n// @amadeus permissions media.local media.cloud media.shared\nexport default () => {};",
    { id: "media-demo" }
  );
  assert.deepEqual(explicit.errors, []);
  assert.deepEqual(explicit.permissions, ["media.local", "media.cloud", "media.shared"]);

  const inferred = parsePluginManifest(
    "export default (amadeus) => { amadeus.media.local.list(); amadeus.media.cloud.url('a.png'); amadeus.media.shared.usage(); };",
    { id: "media-inferred" }
  );
  assert.ok(inferred.permissions.includes("media.local"));
  assert.ok(inferred.permissions.includes("media.cloud"));
  assert.ok(inferred.permissions.includes("media.shared"));
});

test("pluginServices exposes amadeus.assets without extra permissions and enforces media.* permissions", () => {
  const cleanups = new Set();
  const host = { getOwner: () => USER_A, api: async () => ({}), showNotice: () => {} };

  const svcNoMedia = pluginServices("demo", host, cleanups, null, {
    enforcedPermissions: new Set(["db.local"]),
    assetSource: "local",
  });
  assert.equal(
    svcNoMedia.assets.url("sprites/hero.png", { version: "abc123" }),
    "/app/api/plugins/assets/demo/sprites/hero.png?source=local&v=abc123"
  );
  assert.throws(() => svcNoMedia.media.cloud.url("a.png"), /нет разрешения плагина: media\.cloud/);
  assert.throws(() => svcNoMedia.media.shared.url("a.png"), /нет разрешения плагина: media\.shared/);

  const svcWithMedia = pluginServices("demo", host, cleanups, null, {
    enforcedPermissions: new Set(["media.cloud", "media.shared"]),
    assetSource: "catalog",
  });
  assert.equal(
    svcWithMedia.assets.url("bgm/theme.mp3"),
    "/app/api/plugins/assets/demo/bgm/theme.mp3?source=catalog"
  );
  assert.equal(svcWithMedia.media.cloud.url("covers/1.webp"), "/app/api/plugins/media/file/demo/covers/1.webp");
  assert.equal(
    svcWithMedia.media.shared.url("board/2.png", { version: "v1" }),
    "/app/api/plugins/media/shared/file/demo/board/2.png?v=v1"
  );
  for (const fn of cleanups) fn();
});

test("pluginMedia and sharedPluginMedia isolate owners, enforce quotas, and support CRUD", async (t) => {
  const root = makeTempDir("amadeus-media-unit-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const putA = await pluginMedia(root, USER_A, {
    action: "put",
    id: "radio",
    key: "covers/track1.png",
    bytes: TINY_PNG,
    expectedOwner: USER_A,
  });
  assert.equal(putA.item.key, "covers/track1.png");
  assert.equal(putA.item.mime, "image/png");
  assert.equal(putA.usage.bytes, TINY_PNG.length);
  assert.equal(putA.usage.count, 1);

  // Isolation: USER_B cannot see USER_A's cloud media
  const gotB = await pluginMedia(root, USER_B, { action: "get", id: "radio", key: "covers/track1.png" });
  assert.equal(gotB, null);

  // Account switch protection
  await assert.rejects(
    () =>
      pluginMedia(root, USER_A, {
        action: "put",
        id: "radio",
        key: "x.bin",
        bytes: Buffer.from("123"),
        expectedOwner: USER_B,
      }),
    { status: 403 }
  );

  // Quota enforcement
  await assert.rejects(
    () =>
      pluginMedia(
        root,
        USER_A,
        { action: "put", id: "radio", key: "big.bin", bytes: Buffer.alloc(1024), expectedOwner: USER_A },
        { limit: 512, totalLimit: 2048 }
      ),
    { status: 507 }
  );

  // Shared pool is accessible across owners
  await sharedPluginMedia(root, USER_A, {
    action: "put",
    id: "board",
    key: "shared/pic.png",
    bytes: TINY_PNG,
    expectedOwner: USER_A,
  });
  const sharedReadByB = await sharedPluginMedia(root, USER_B, {
    action: "get",
    id: "board",
    key: "shared/pic.png",
  });
  assert.ok(sharedReadByB);
  assert.equal(sharedReadByB.size, TINY_PNG.length);

  const listed = await sharedPluginMedia(root, USER_B, { action: "list", id: "board", prefix: "shared/" });
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].key, "shared/pic.png");

  const del = await sharedPluginMedia(root, USER_B, {
    action: "delete",
    id: "board",
    key: "shared/pic.png",
    expectedOwner: USER_B,
  });
  assert.equal(del.deleted, true);
  assert.equal(del.usage.count, 0);
});

test("MCP filePath/saveToPath, lightweight SSE apply, static assets promote, and HTTP Range/ETag", async (t) => {
  const dir = makeTempDir("amadeus-plugin-media-e2e-");
  const pluginsDir = path.join(dir, "plugins");
  const workDir = path.join(dir, "work");
  fs.mkdirSync(workDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const srv = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    dbPath: path.join(dir, "amadeus.db"),
    pluginsDir,
    internalKey: INTERNAL_KEY,
  });
  await new Promise((r) => srv.server.listen(0, "127.0.0.1", r));
  const { port } = srv.server.address();
  t.after(() => new Promise((r) => srv.server.close(r)));

  const sess = srv.db.createSession(USER_A, {
    engine: "codex",
    title: "media test",
    mcps: [{ bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "plugins" }],
  });

  // Capture SSE events sent by eventBus
  const sseEvents = [];
  const origBroadcast = srv.eventBus.broadcast;
  srv.eventBus.broadcast = (owner, event, payload) => {
    sseEvents.push({ owner, event, payload });
    return origBroadcast(owner, event, payload);
  };

  // Prepare files on disk for MCP filePath / agentsMdPath / iconPath / upload_plugin_asset
  const jsFile = path.join(workDir, "media-plugin.js");
  const bigCode = `// @amadeus isolated\n// @amadeus permissions media.cloud media.shared\nconst pad = "${"Z".repeat(320 * 1024)}";\nexport default () => pad.length;\n`;
  fs.writeFileSync(jsFile, bigCode, "utf8");
  const agentsFile = path.join(workDir, "AGENTS.md");
  fs.writeFileSync(agentsFile, SAMPLE_AGENTS_MD, "utf8");
  const iconFile = path.join(workDir, "cover.png");
  fs.writeFileSync(iconFile, TINY_PNG);
  const soundFile = path.join(workDir, "beep.wav");
  const soundBytes = Buffer.from("0123456789ABCDEFGHIJ", "utf8");
  fs.writeFileSync(soundFile, soundBytes);

  const envA = resolveExecutionWorkspace({
    session: sess,
    userBase: path.join(dir, "repos"),
    pcWorkspaceProxy: srv.pcWorkspaceProxy,
    pcApiUrl: `http://127.0.0.1:${port}/internal/pc-tools`,
  });
  const mcpSpec = envA.mcpUser.find((m) => m.name === "plugins");
  assert.ok(mcpSpec);

  const savedOutPath = path.join(workDir, "pulled", "media-plugin-out.js");

  // 1. Apply plugin via filePath + agentsMdPath + iconPath, upload asset via filePath, list_plugins with saveToPath
  const mcpReplies = await callAmadeusMcp(mcpSpec, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "apply_plugin",
        arguments: {
          id: "media-kit",
          name: "медиа набор",
          filePath: jsFile,
          agentsMdPath: agentsFile,
          iconPath: iconFile,
        },
      },
    },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "upload_plugin_asset",
        arguments: {
          id: "media-kit",
          path: "sfx/beep.wav",
          filePath: soundFile,
        },
      },
    },
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "list_plugin_assets",
        arguments: { id: "media-kit" },
      },
    },
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "list_plugins",
        arguments: { id: "media-kit", saveToPath: savedOutPath },
      },
    },
    {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "publish_plugin",
        arguments: {
          id: "media-kit",
          name: "медиа набор",
          filePath: jsFile,
          agentsMdPath: agentsFile,
        },
      },
    },
  ]);

  const parseTool = (id) => JSON.parse(mcpReplies.find((r) => r.id === id).result.content[0].text);

  const applyRes = parseTool(2);
  assert.equal(applyRes.ok, true, JSON.stringify(applyRes));
  assert.equal(applyRes.plugin.id, "media-kit");

  // Lightweight SSE apply for >256 KB plugin omits inline code
  const applyEvent = sseEvents.find((e) => e.event === "plugins" && e.payload?.action === "apply");
  assert.ok(applyEvent);
  assert.equal(applyEvent.payload.plugin.codeOmitted, true);
  assert.equal(applyEvent.payload.plugin.code, undefined);

  const assetUp = parseTool(3);
  assert.equal(assetUp.ok, true, JSON.stringify(assetUp));
  assert.equal(assetUp.asset.path, "sfx/beep.wav");
  assert.equal(assetUp.asset.scope, "local");

  const assetList = parseTool(4);
  assert.equal(assetList.ok, true);
  assert.equal(assetList.assets.length, 1);
  assert.equal(assetList.assets[0].source, "local");

  const pulled = parseTool(5);
  assert.equal(pulled.ok, true);
  assert.equal(pulled.plugin.code, undefined);
  assert.equal(pulled.plugin.savedTo, savedOutPath);
  assert.equal(fs.readFileSync(savedOutPath, "utf8"), bigCode);

  const pubRes = parseTool(6);
  assert.equal(pubRes.ok, true, JSON.stringify(pubRes));

  // 2. After publish, static asset is promoted to catalog and readable by USER_B with Range & ETag
  const assetUrl = `http://127.0.0.1:${port}/app/api/plugins/assets/media-kit/sfx/beep.wav`;
  const fullRes = await fetch(assetUrl, {
    headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": USER_B },
  });
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers.get("content-type"), "audio/wav");
  assert.equal(fullRes.headers.get("accept-ranges"), "bytes");
  assert.match(fullRes.headers.get("content-security-policy") || "", /sandbox/);
  const etag = fullRes.headers.get("etag");
  assert.ok(etag);
  assert.deepEqual(Buffer.from(await fullRes.arrayBuffer()), soundBytes);

  // 304 Not Modified via If-None-Match
  const notModRes = await fetch(assetUrl, {
    headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": USER_B, "if-none-match": etag },
  });
  assert.equal(notModRes.status, 304);

  // 206 Partial Content via Range
  const rangeRes = await fetch(assetUrl, {
    headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": USER_B, range: "bytes=4-9" },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("content-range"), "bytes 4-9/20");
  assert.equal(await rangeRes.text(), "456789");

  // 416 on invalid range
  const badRangeRes = await fetch(assetUrl, {
    headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": USER_B, range: "bytes=50-60" },
  });
  assert.equal(badRangeRes.status, 416);

  // Immutable cache header when ?v=<sha256> matches
  const sha = fullRes.headers.get("x-amadeus-sha256");
  const immRes = await fetch(`${assetUrl}?v=${sha}`, {
    method: "HEAD",
    headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": USER_B },
  });
  assert.equal(immRes.status, 200);
  assert.match(immRes.headers.get("cache-control") || "", /immutable/);

  // Non-author cannot overwrite catalog asset
  const forbidRes = await fetch(
    `http://127.0.0.1:${port}/app/api/plugins/assets/upload?id=media-kit&path=sfx/beep.wav&scope=catalog`,
    {
      method: "POST",
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": USER_B },
      body: Buffer.from("hacked"),
    }
  );
  assert.equal(forbidRes.status, 403);

  // 3. HTTP runtime media routes: cloud & shared PUT / GET (Range) / list / delete
  const mediaPutRes = await fetch(
    `http://127.0.0.1:${port}/app/api/plugins/media/put?id=media-kit&key=clips/demo.wav&owner=${USER_A}`,
    {
      method: "PUT",
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": USER_A, "content-type": "audio/wav" },
      body: soundBytes,
    }
  );
  assert.equal(mediaPutRes.status, 200);
  const mediaPutJson = await mediaPutRes.json();
  assert.equal(mediaPutJson.ok, true);
  assert.equal(mediaPutJson.item.key, "clips/demo.wav");

  // Cloud isolation via HTTP: USER_B gets 404
  const mediaIsoRes = await fetch(
    `http://127.0.0.1:${port}/app/api/plugins/media/file/media-kit/clips/demo.wav`,
    { headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": USER_B } }
  );
  assert.equal(mediaIsoRes.status, 404);

  // USER_A reads with Range
  const mediaRangeRes = await fetch(
    `http://127.0.0.1:${port}/app/api/plugins/media/file/media-kit/clips/demo.wav`,
    { headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": USER_A, range: "bytes=10-14" } }
  );
  assert.equal(mediaRangeRes.status, 206);
  assert.equal(await mediaRangeRes.text(), "ABCDE");

  // Shared media PUT by USER_A, GET by USER_B, DELETE by USER_B
  const shPut = await fetch(
    `http://127.0.0.1:${port}/app/api/plugins/media/shared/put?id=media-kit&key=wall/img.png&owner=${USER_A}`,
    {
      method: "PUT",
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": USER_A },
      body: TINY_PNG,
    }
  );
  assert.equal(shPut.status, 200);

  const shGet = await fetch(
    `http://127.0.0.1:${port}/app/api/plugins/media/shared/file/media-kit/wall/img.png`,
    { headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": USER_B } }
  );
  assert.equal(shGet.status, 200);
  assert.deepEqual(Buffer.from(await shGet.arrayBuffer()), TINY_PNG);

  const shDel = await fetch(`http://127.0.0.1:${port}/app/api/plugins/media/shared/delete`, {
    method: "POST",
    headers: {
      "x-amadeus-internal-key": INTERNAL_KEY,
      "x-amadeus-owner": USER_B,
      "content-type": "application/json",
    },
    body: JSON.stringify({ owner: USER_B, id: "media-kit", key: "wall/img.png" }),
  });
  assert.equal(shDel.status, 200);
  const shDelJson = await shDel.json();
  assert.equal(shDelJson.deleted, true);
});
