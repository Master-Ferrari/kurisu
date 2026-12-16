import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createClientsRegistry,
  parseClientChangelog,
  validateClientFiles,
  validateClientId,
} from "./clients-registry.mjs";
import { createAmadeusClient, OFFICIAL_CLIENT_VERSION, WEB_VERSION } from "./public/sdk/amadeus-client.js";
import { buildUnifiedClientRows, CLIENT_AGENT_PROMPT, hasClientUpdate } from "./public/modules/clients-store.js";
import { compareCoreVersion, formatClientVersion, isWebUiOutdated, parseWebReleaseInfo } from "./public/modules/formatters.js";
import { PC_MCP_SCRIPT, resolveExecutionWorkspace } from "./sandbox.mjs";
import { createChatApiServer } from "./server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INTERNAL_KEY = "c".repeat(48);
const ADMIN_OWNER = "332387588";
const USER_A = "187882872";
const USER_B = "187882873";

function runMcpRequests(env, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PC_MCP_SCRIPT], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString("utf8"); });
    child.stderr.on("data", (d) => { err += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", () => {
      const lines = out.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      resolve({ responses: lines, stderr: err });
    });
    for (const r of requests) {
      child.stdin.write(JSON.stringify(r) + "\n");
    }
    child.stdin.end();
  });
}

test("clients-registry validates ids, files, drafts isolation, publish promotion and permissions", () => {
  assert.equal(validateClientId("default").ok, false);
  assert.equal(validateClientId("sdk").ok, false);
  assert.equal(validateClientId("draft").ok, false);
  assert.equal(validateClientId("neon-ui").ok, true);

  assert.equal(validateClientFiles({ "../evil.js": "1" }).ok, false);
  assert.equal(validateClientFiles({ "app.exe": "1" }).ok, false);

  const autoWrap = validateClientFiles({ "app.js": "console.log(1);", "styles.css": "body{}" }, { name: "неон" });
  assert.equal(autoWrap.ok, true);
  assert.match(autoWrap.files["index.html"], /styles\.css/);
  assert.match(autoWrap.files["index.html"], /app\.js/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-clients-reg-"));
  try {
    const reg = createClientsRegistry({ clientsDir: tmpDir });
    const saved = reg.saveDraft({
      owner: USER_A,
      authorName: "@alice",
      id: "neon-ui",
      name: "неон интерфейс",
      version: "1.0.0",
      targetCoreVersion: "3.9.5",
      description: "тёмная тема для Amadeus",
      changelog: "первый выпуск",
      files: {
        "index.html": "<!doctype html><html><head></head><body><div id='app'></div></body></html>",
        "app.js": "export const ok = true;",
      },
    });
    assert.equal(saved.draft.id, "neon-ui");
    assert.equal(reg.listDrafts(USER_A).length, 1);
    assert.equal(reg.listDrafts(USER_B).length, 0);
    assert.equal(reg.readDraftFile(USER_B, "neon-ui", "index.html"), null);
    assert.ok(reg.readDraftFile(USER_A, "neon-ui", "index.html"));

    // Promote draft to shared catalog
    const pub = reg.publish({
      id: "neon-ui",
      owner: USER_A,
      authorName: "@alice",
      fromDraft: true,
    });
    assert.equal(pub.isUpdate, false);
    assert.equal(pub.client.version, "1.0.0");
    assert.equal(reg.list().length, 1);

    // Another non-admin user cannot overwrite or unpublish
    assert.throws(
      () => reg.publish({ id: "neon-ui", name: "чужой", version: "1.0.1", files: { "app.js": "1" }, owner: USER_B }),
      /другому автору/
    );
    assert.throws(
      () => reg.remove("neon-ui", { owner: USER_B, isAdmin: false }),
      /только автор или администратор/
    );

    // Persistence across reload
    const reg2 = createClientsRegistry({ clientsDir: tmpDir });
    assert.equal(reg2.list().length, 1);
    assert.equal(reg2.get("neon-ui").files["app.js"], "export const ok = true;");

    // Admin can unpublish
    const removed = reg2.remove("neon-ui", { owner: ADMIN_OWNER, isAdmin: true });
    assert.equal(removed.removed, true);
    assert.equal(reg2.list().length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("parseClientChangelog filters entries strictly newer than sinceVersion", () => {
  const sample = [
    "# Changelog",
    "## /425 · 2026-12-16",
    "- single-number web version",
    "",
    "## v3.10.5 · 2026-12-20",
    "- new voice feature",
    "",
    "## v3.9.5 · 2026-12-15",
    "- split transport sdk",
  ].join("\n");
  const all = parseClientChangelog(sample);
  assert.equal(all.entries.length, 3);
  const newerLegacy = parseClientChangelog(sample, "3.9.5");
  assert.equal(newerLegacy.entries.length, 2);
  assert.equal(newerLegacy.entries[0].version, "425");
  assert.equal(newerLegacy.entries[1].version, "3.10.5");
  const newerFromLastLegacy = parseClientChangelog(sample, "3.10.5");
  assert.equal(newerFromLastLegacy.entries.length, 1);
  assert.equal(newerFromLastLegacy.entries[0].version, "425");
  const newerWeb = parseClientChangelog(sample, "424");
  assert.equal(newerWeb.entries.length, 1);
  assert.equal(newerWeb.entries[0].version, "425");
  const none = parseClientChangelog(sample, "425");
  assert.equal(none.entries.length, 0);
});

test("SDK transport client and clients-store helpers work cleanly", async () => {
  const seen = [];
  const client = createAmadeusClient({
    fetchImpl: async (url, opts) => {
      seen.push({ url, opts });
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, officialVersion: OFFICIAL_CLIENT_VERSION }),
      };
    },
  });
  assert.equal(client.version.officialVersion, OFFICIAL_CLIENT_VERSION);
  const cap = await client.clients.capabilities();
  assert.equal(cap.ok, true);
  assert.equal(seen[0].url, "/app/api/clients/capabilities");

  await client.sessions.send({ sessionKey: "k1", text: "hi" });
  const sentBody = JSON.parse(seen[1].opts.body);
  assert.ok(sentBody.clientMsgId);
  assert.ok(sentBody.approvalClient);

  const rows = buildUnifiedClientRows({
    officialVersion: "3.10.5",
    catalog: [
      { id: "neon", name: "неон", version: "1.2.0", targetCoreVersion: "3.9.5", sha256: "bbb" },
    ],
    installed: {
      neon: { id: "neon", version: "1.1.0", sha256: "aaa", source: "catalog" },
    },
  });
  assert.equal(rows.catalogRows[0].hasUpdate, true);
  assert.equal(rows.catalogRows[0].behindOfficial, true);
  assert.equal(hasClientUpdate(rows.catalogRows[0], { version: "1.2.0", sha256: "bbb" }), false);

  assert.equal(OFFICIAL_CLIENT_VERSION, String(WEB_VERSION));
  assert.equal(formatClientVersion("3.9.6", 425), "3.9.6/425");
  assert.equal(formatClientVersion("v3.9.6", "425"), "3.9.6/425");
  assert.equal(formatClientVersion("3.9.6", ""), "3.9.6");
  assert.equal(compareCoreVersion("425", "424") > 0, true);
  assert.equal(compareCoreVersion("425", "3.18.17") > 0, true);
  assert.equal(compareCoreVersion("3.18.17", "425") < 0, true);

  const parsedWeb = parseWebReleaseInfo('export const WEB_VERSION = 425;\nexport const OFFICIAL_CLIENT_VERSION = "425";\n');
  assert.deepEqual(parsedWeb, { webVersion: 425, revision: 425, version: "425" });
  assert.equal(isWebUiOutdated({ webLatestVersion: 425 }, 425), false);
  assert.equal(isWebUiOutdated({ webLatestVersion: 426 }, 425), true);
  assert.equal(isWebUiOutdated({ webLatestVersion: "426" }, "425"), true);
  assert.equal(isWebUiOutdated({ webLatestVersion: "425" }, "3.18.17"), true);
});

test("Core HTTP routes, hosted client HTML injection, and built-in clients MCP work end-to-end", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-clients-srv-"));
  const srv = createChatApiServer({
    internalKey: INTERNAL_KEY,
    openclawConfig: {
      channels: {
        telegram: { allowFrom: [ADMIN_OWNER, USER_A, USER_B] },
      },
    },
    dbPath: path.join(tmpDir, "amadeus.db"),
    clientsDir: path.join(tmpDir, "clients"),
    pluginsDir: path.join(tmpDir, "plugins"),
  });
  t.after(() => {
    srv.shutdown();
    try { srv.server.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  const { port } = srv.server.address();
  const base = `http://127.0.0.1:${port}`;
  const headersFor = (owner) => ({
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": owner,
  });

  // 1. SDK static assets served cleanly
  const sdkRes = await fetch(`${base}/app/sdk/amadeus-client.js`);
  assert.equal(sdkRes.status, 200);
  const sdkCode = await sdkRes.text();
  assert.match(sdkCode, /createAmadeusClient/);

  // 2. Capabilities & changelog endpoints
  const capRes = await fetch(`${base}/app/api/clients/capabilities`, { headers: headersFor(USER_A) });
  assert.equal(capRes.status, 200);
  const cap = await capRes.json();
  assert.equal(cap.officialVersion, OFFICIAL_CLIENT_VERSION);
  assert.equal(cap.webVersion, WEB_VERSION);
  assert.match(cap.clientVersion, /^\d+\.\d+\.\d+$/);
  assert.ok(cap.features.includes("clients"));

  const chRes = await fetch(`${base}/app/api/clients/changelog`, { headers: headersFor(USER_A) });
  const ch = await chRes.json();
  assert.equal(ch.ok, true);
  assert.ok(ch.entries.some((e) => e.version === "3.9.5"));

  // 3. Builtin clients MCP spawned via sandbox & invoked over stdio JSON-RPC
  const spawnInfo = resolveExecutionWorkspace({
    session: { owner: USER_A, key: "v3:codex:test", mcps: [{ name: "clients", builtin: true, bindingId: "amadeus" }] },
    userBase: path.join(tmpDir, "repos"),
    pcWorkspaceProxy: srv.pcWorkspaceProxy,
    pcApiUrl: `${base}/internal/pc-tools`,
  });
  const clientsMcp = spawnInfo.mcpUser.find((m) => m.name === "clients");
  assert.ok(clientsMcp, "clients builtin MCP should be wired in sandbox");
  assert.equal(clientsMcp.envMap.AMADEUS_ONLY_CLIENTS, "1");
  assert.match(spawnInfo.workspaceHint, /read_client_guide/);

  const { responses } = await runMcpRequests(clientsMcp.envMap, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_client_guide", arguments: {} } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_client_changelog", arguments: { sinceVersion: "3.9.4" } } },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "list_sdk_files", arguments: {} } },
    {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "install_local_client",
        arguments: {
          id: "minimal-chat",
          name: "минимал чат",
          version: "1.0.0",
          targetCoreVersion: "3.9.5",
          description: "простой альтернативный веб-клиент",
          changelog: "базовый чат",
          files: {
            "index.html": "<!doctype html><html><head><title>Minimal</title></head><body><h1>hi</h1></body></html>",
            "app.js": "window.AmadeusClientHost?.ready();",
          },
        },
      },
    },
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_clients", arguments: { id: "minimal-chat" } } },
    { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "publish_client", arguments: { id: "minimal-chat" } } },
  ]);

  assert.equal(responses[0].result.serverInfo.name, "clients");
  const toolNames = responses[1].result.tools.map((x) => x.name);
  assert.ok(toolNames.includes("read_client_guide"));
  assert.ok(toolNames.includes("read_client_changelog"));
  assert.ok(toolNames.includes("install_local_client"));
  assert.ok(toolNames.includes("publish_client"));
  assert.match(responses[1].result.tools.find((x) => x.name === "list_clients").description, /builds/i);
  assert.match(responses[2].result.content[0].text, /AmadeusClientHost/);
  assert.match(responses[2].result.content[0].text, /github\.com\/Master-Ferrari\/kurisu/);
  assert.ok(responses[2].result.content[0].text.includes("/" + WEB_VERSION));

  // Prompt stays compact (delegates details to MCP clients + read_client_guide) and matches client-host.js
  assert.match(CLIENT_AGENT_PROMPT, /\bclients\b/);
  assert.match(CLIENT_AGENT_PROMPT, /request_mcp/);
  assert.match(CLIENT_AGENT_PROMPT, /read_client_guide/);
  assert.doesNotMatch(CLIENT_AGENT_PROMPT, /install_local_client|publish_client/);
  const clientHostSrc = fs.readFileSync(path.join(__dirname, "public", "sdk", "client-host.js"), "utf8");
  assert.ok(clientHostSrc.includes(JSON.stringify(CLIENT_AGENT_PROMPT)));

  const chTool = JSON.parse(responses[3].result.content[0].text);
  assert.equal(chTool.ok, true);
  assert.ok(chTool.entries.some((e) => e.version === "3.9.5"));

  const sdkList = JSON.parse(responses[4].result.content[0].text);
  assert.equal(sdkList.ok, true);
  assert.ok(sdkList.files.some((f) => f.path === "sdk/amadeus-client.js"));

  const draftRes = JSON.parse(responses[5].result.content[0].text);
  assert.equal(draftRes.ok, true);
  assert.equal(draftRes.url, "/app/clients/draft/minimal-chat/");

  const getDraftTool = JSON.parse(responses[6].result.content[0].text);
  assert.equal(getDraftTool.ok, true);
  assert.equal(getDraftTool.source, "draft");
  assert.ok(getDraftTool.client.files["app.js"]);

  const pubRes = JSON.parse(responses[7].result.content[0].text);
  assert.equal(pubRes.ok, true);
  assert.equal(pubRes.url, "/app/clients/minimal-chat/");

  // 4. Draft URL is private to USER_A, published URL is visible to USER_B with injected client-host.js
  const draftOwn = await fetch(`${base}/app/clients/draft/minimal-chat/`, { headers: headersFor(USER_A) });
  assert.equal(draftOwn.status, 200);
  const draftHtml = await draftOwn.text();
  assert.match(draftHtml, /\/app\/sdk\/client-host\.js/);
  assert.match(draftHtml, /__AMADEUS_CLIENT_META__/);

  const draftOther = await fetch(`${base}/app/clients/draft/minimal-chat/`, { headers: headersFor(USER_B) });
  assert.equal(draftOther.status, 404);

  const pubOther = await fetch(`${base}/app/clients/minimal-chat/`, { headers: headersFor(USER_B) });
  assert.equal(pubOther.status, 200);
  const pubHtml = await pubOther.text();
  assert.match(pubHtml, /\/app\/sdk\/client-host\.js/);

  const pubJs = await fetch(`${base}/app/clients/minimal-chat/app.js`, { headers: headersFor(USER_B) });
  assert.equal(pubJs.status, 200);
  assert.match(await pubJs.text(), /AmadeusClientHost/);

  // 5. Standalone global rework client + upload_client_build + repo link in guide
  assert.match(responses[2].result.content[0].text, /https:\/\/github\.com\/Master-Ferrari\/kurisu/);
  assert.ok(toolNames.includes("upload_client_build"));

  const fakeExe = Buffer.from("MZ-fake-standalone-binary-v1");
  const { responses: swRes } = await runMcpRequests(clientsMcp.envMap, [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "install_local_client",
        arguments: {
          id: "rework-win",
          kind: "standalone",
          name: "глобальный реворк",
          version: "1.0.0",
          description: "отдельная сборка под windows",
        },
      },
    },
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "upload_client_build",
        arguments: {
          id: "rework-win",
          target: "windows",
          contentBase64: fakeExe.toString("base64"),
        },
      },
    },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "publish_client",
        arguments: { id: "rework-win" },
      },
    },
  ]);

  const swDraft = JSON.parse(swRes[0].result.content[0].text);
  assert.equal(swDraft.ok, true);
  assert.equal(swDraft.draft.kind, "standalone");
  assert.equal(swDraft.draft.hasWebBundle, false);

  const swUp = JSON.parse(swRes[1].result.content[0].text);
  assert.equal(swUp.ok, true);
  assert.equal(swUp.build.target, "windows");
  assert.equal(swUp.build.size, fakeExe.length);

  const swPub = JSON.parse(swRes[2].result.content[0].text);
  assert.equal(swPub.ok, true);
  assert.equal(swPub.client.kind, "standalone");
  assert.ok(swPub.client.builds.windows);

  // Draft build is private to USER_A, promoted catalog build is downloadable by USER_B
  const draftBuildOther = await fetch(`${base}/app/api/clients/build?id=rework-win&target=windows&source=draft`, {
    headers: headersFor(USER_B),
  });
  assert.equal(draftBuildOther.status, 404);

  const catBuildOther = await fetch(`${base}/app/api/clients/build?id=rework-win&target=windows&source=catalog`, {
    headers: headersFor(USER_B),
  });
  assert.equal(catBuildOther.status, 200);
  assert.match(catBuildOther.headers.get("content-disposition") || "", /rework-win-windows\.exe/);
  assert.equal(Buffer.from(await catBuildOther.arrayBuffer()).toString("utf8"), fakeExe.toString("utf8"));
});
