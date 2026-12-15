import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { createNodeRegistry } from "../../amadeus-chat-api/node-registry.mjs";

const { CORE_HOST: host, CORE_PORT, OWNER_ID: owner, AMADEUS_PKI: dir } = process.env;
const fingerprint = new X509Certificate(fs.readFileSync("certs/node.crt")).fingerprint256;
const registry = createNodeRegistry({
  adminService: { hasAgyAccess: () => true },
  config: { host, port: Number(CORE_PORT), key: dir + "/core.key", cert: dir + "/core.crt", ca: dir + "/ca.crt",
    nodes: [{ id: "nd2", engines: ["agy", "codex"], fingerprint, owners: [owner, "22222"] }] },
});
try {
  for (let i = 0; i < 450 && !registry.lookup(owner, "nd2").online; i++) await delay(200);
  const node = registry.lookup(owner, "nd2");
  assert.ok(node.online, "node failed to register");
  assert.deepEqual(node.engines, ["agy", "codex"]);
  for (const engine of node.engines) {
    const session = { owner, nodeId: "nd2", engine };
    const remote = registry.resolve(session);
    assert.equal(await remote.abortTurn("nonexistent"), false);
    await assert.rejects(remote.readContextUsage({
      session: { ...session, owner: "22222" }, workspaceEnv: { mcpUser: [] },
    }), /invalid route/);
  }
  console.log("mTLS registration, both engine adapters and owner isolation passed");
} finally { registry.close(); }
