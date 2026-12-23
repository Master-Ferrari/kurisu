import assert from "node:assert/strict";
import https from "node:https";
import fs from "node:fs";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { createNodeRegistry } from "../../amadeus-chat-api/node-registry.mjs";
import { NODE_VERSION } from "../node-version.mjs";

const { CORE_HOST: host, AMADEUS_PKI: dir } = process.env;
const owner = "11111";
const db = new DatabaseSync(":memory:");
const registry = createNodeRegistry({ db,
  adminService: { hasAgyAccess: () => true, getAllowList: () => [owner, "22222"], nodeContacts: () => [] },
});
const server = https.createServer({
  key: fs.readFileSync(dir + "/core.key"), cert: fs.readFileSync(dir + "/core.crt"),
}, async (req, res) => {
  try { await registry.enrollment.http(req, res, req.url); }
  catch (err) { console.error(err.message); res.writeHead(err.status || 500).end(); }
});
try {
  server.listen(0, host);
  await once(server, "listening");
  process.env.AMADEUS_PUBLIC_URL = "https://" + host + ":" + server.address().port;
  const { invitation } = registry.enrollment.admin({ owner, action: "issue" });
  fs.writeFileSync(dir + "/invitation", invitation, { mode: 0o600 });
  for (let i = 0; i < 450 && !registry.list(owner).some(n => n.id === "nd2" && n.online); i++) await delay(200);
  const node = registry.lookup(owner, "nd2");
  assert.ok(node.online, "node failed to register");
  assert.deepEqual(node.engines, ["agy", "codex"]);
  assert.throws(() => registry.lookup("22222", "nd2"));
  assert.equal(registry.access.panel(owner, { action: "get", id: "nd2" }).node.ownerOnly, false);
  registry.access.panel(owner, { action: "grant", id: "nd2", target: "22222", engine: "codex", enabled: true });
  const guest = registry.lookup("22222", "nd2");
  assert.equal(guest.online, true);
  assert.deepEqual(guest.engines, ["codex"]);
  for (const engine of node.engines) {
    const session = { owner, nodeId: "nd2", engine };
    const remote = registry.resolve(session);
    assert.equal(await remote.abortTurn("nonexistent"), false);
    await assert.rejects(remote.readContextUsage({
      session: { ...session, owner: "22222" }, workspaceEnv: { mcpUser: [] },
    }), /invalid route/);
  }
  console.log("HTTPS registration, both engine adapters and owner isolation passed");
  for (let i = 0; i < 150 && !fs.existsSync(dir + "/paired"); i++) await delay(200);
  assert.ok(fs.existsSync(dir + "/paired"));
  const updates = registry.updates;
  const status = () => updates.status("nd2");
  assert.equal(status().version, NODE_VERSION);
  let activeFixture = null;
  updates.configure({
    getHubRelease: async () => activeFixture,
    getUpdateMode: () => "fast",
    isNodeAutoUpdateEnabled: () => true,
  });
  for (const [n, mode] of [[NODE_VERSION + 1, "fast"], [NODE_VERSION + 2, "fast"], [NODE_VERSION + 3, "hard"]]) {
    activeFixture = { version: n, bytes: fs.readFileSync(dir + "/fixtures/" + n) };
    updates.request("nd2", mode);
    for (let i = 0; i < 300 && !["updated", "rolled-back", "failed"].includes(status().phase); i++) await delay(200);
    console.log("update result", status());
    assert.equal(status().phase, n === NODE_VERSION + 2 ? "rolled-back" : "updated");
    assert.equal(status().version, n === NODE_VERSION + 2 ? NODE_VERSION + 1 : n);
  }
  fs.writeFileSync(dir + "/ready", "1");
  for (let i = 0; i < 150 && !fs.existsSync(dir + "/crashed"); i++) await delay(200);
  await delay(500);
  for (let i = 0; i < 300 && !registry.lookup(owner, "nd2").online; i++) await delay(200);
  assert.equal(status().version, NODE_VERSION + 3);
  console.log("engine crash recovery passed");
} finally {
  registry.close();
  server.close();
  server.closeAllConnections();
  db.close();
}
