import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { generateKeyPairSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createNodeUpdates } from "./node-updates.mjs";
import { createNodeAccess } from "./node-access.mjs";
import { createTurnPool } from "./turn-pool.mjs";
import { pack } from "../amadeus-node/docker/pack.mjs";
import { decode } from "../amadeus-node/docker/release.mjs";

test("release verifies before extraction, rejects tampering, foreign keys and traversal", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const sign = extra => pack(101, "a".repeat(40), privateKey, extra);
  const bytes = sign();
  assert.equal(decode(bytes, key).version, 101);
  assert.throws(() => decode(bytes), /signature/);
  const altered = JSON.parse(bytes);
  altered.data = "AAAA" + altered.data.slice(4);
  assert.throws(() => decode(JSON.stringify(altered), key), /signature/);
  assert.throws(() => decode(sign({ "amadeus-node/../bad.js": "bad" }), key), /file/);
});

test("node update normal mode waits passively without blocking node sessions, fast drains only that node, hard aborts only that node", async () => {
  const fakeBundle = Buffer.from("signed-bundle-v102");

  // 1. normal mode: does NOT block nd2 while waiting; waits until both busy and queued reach 0
  {
    const calls = [];
    const route = { link: { version: 100, async call(method, args) {
      assert.equal(method, "update");
      calls.push(args);
      route.link = { version: args.target };
      return "switching";
    } } };
    let pendingOnNd2 = 1;
    const updates = createNodeUpdates(new Map([["nd2", route]]), () => setImmediate());
    updates.configure({
      getHubRelease: async () => ({ version: 102, bytes: fakeBundle }),
      getUpdateMode: () => "normal",
      isNodeAutoUpdateEnabled: () => true,
      pendingQueuedForNode: (id) => (id === "nd2" ? pendingOnNd2 : 0),
    });
    const pool = createTurnPool(session => !updates.blocked(session.nodeId));
    updates.bind(pool);
    const rel1 = pool.claim({ key: "1", nodeId: "nd2" });
    await updates.syncFromHub();
    await setImmediate();
    assert.equal(updates.status("nd2").phase, "waiting");
    assert.equal(updates.blocked("nd2"), false, "normal mode must NOT block new turns");

    // Another turn on nd2 can still claim while waiting!
    const rel2 = pool.claim({ key: "2", nodeId: "nd2" });
    assert.ok(rel2);
    rel1();
    rel2();
    await setImmediate();
    assert.equal(calls.length, 0, "still waiting for pending queued turns on nd2");

    pendingOnNd2 = 0;
    for (let i = 0; i < 20 && updates.status("nd2").phase !== "updated"; i++) await setImmediate();
    assert.equal(updates.status("nd2").phase, "updated");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].force, false);
    assert.equal(calls[0].bundle, fakeBundle.toString("base64"));
    updates.close();
  }

  // 2. fast mode: blocks ONLY nd2, lets nd3 run freely, drains active turns then switches
  {
    const calls = [];
    const route = { link: { version: 100, async call(method, args) {
      calls.push(args);
      route.link = { version: args.target };
      return "switching";
    } } };
    const phases = [];
    const updates = createNodeUpdates(new Map([["nd2", route]]), () => setImmediate());
    updates.configure({
      getHubRelease: async () => ({ version: 102, bytes: fakeBundle }),
      getUpdateMode: () => "fast",
      isNodeAutoUpdateEnabled: () => true,
    });
    const pool = createTurnPool(session => !updates.blocked(session.nodeId));
    updates.bind(pool, (id, phase) => phases.push(`${id}:${phase}`));
    const release1 = pool.claim({ key: "1", nodeId: "nd2" });
    await updates.syncFromHub();
    await setImmediate();
    assert.equal(updates.status("nd2").phase, "draining");
    assert.equal(updates.blocked("nd2"), true);
    assert.ok(pool.claim({ key: "3", nodeId: "nd3" }), "other nodes must stay unblocked");
    let resumed = false;
    const queued = pool.reserve({ key: "4", nodeId: "nd2" }, new AbortController().signal, () => { resumed = true; });
    assert.equal(resumed, false);
    release1();
    await queued;
    assert.equal(updates.status("nd2").phase, "updated");
    assert.equal(calls[0].force, false);
    assert.deepEqual(phases, ["nd2:draining", "nd2:switching", "nd2:updated"]);
    updates.close();
  }

  // 3. hard mode: aborts ONLY nd2 active turns and switches immediately with force=true
  {
    const calls = [];
    const abortedNodes = [];
    const route = { link: { version: 100, async call(method, args) {
      calls.push(args);
      route.link = { version: args.target };
      return "switching";
    } } };
    const updates = createNodeUpdates(new Map([["nd2", route]]), () => setImmediate());
    updates.configure({
      getHubRelease: async () => ({ version: 102, bytes: fakeBundle }),
      getUpdateMode: () => "hard",
      isNodeAutoUpdateEnabled: () => true,
      abortNodeRuns: (id) => { abortedNodes.push(id); return 1; },
    });
    const pool = createTurnPool(session => !updates.blocked(session.nodeId));
    updates.bind(pool);
    const release1 = pool.claim({ key: "1", nodeId: "nd2" });
    await updates.syncFromHub();
    for (let i = 0; i < 20 && updates.status("nd2").phase !== "updated"; i++) await setImmediate();
    release1();
    assert.deepEqual(abortedNodes, ["nd2"]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].force, true);
    assert.equal(updates.status("nd2").phase, "updated");
    updates.close();
  }
});

test("per-node autoUpdate defaults to enabled and disabling cancels pending update", async () => {
  const db = new DatabaseSync(":memory:");
  const route = { id: "nd2", holder: "1001", engines: ["codex"], link: { version: 100, async call() { return "switching"; } } };
  const routes = new Map([["nd2", route]]);
  const updates = createNodeUpdates(routes, () => setImmediate());
  const access = createNodeAccess({
    db,
    routes,
    adminService: { isAdmin: () => true, getAllowList: () => ["1001"], nodeContacts: () => [] },
    baseOwner: "1001",
    updates,
  });
  updates.configure({
    getHubRelease: async () => ({ version: 105, bytes: Buffer.from("bundle") }),
    getUpdateMode: () => "fast",
    isNodeAutoUpdateEnabled: (id) => access.autoUpdateEnabled(id),
  });
  const pool = createTurnPool(session => !updates.blocked(session.nodeId));
  updates.bind(pool);
  const rel = pool.claim({ key: "busy", nodeId: "nd2" });

  // Default is true
  assert.equal(access.autoUpdateEnabled("nd2"), true);
  assert.equal(access.panel("1001", { action: "get", id: "nd2" }).node.autoUpdate, true);

  await updates.syncFromHub();
  await setImmediate();
  assert.equal(updates.status("nd2").phase, "draining");

  // Disabling auto-update on nd2 cancels draining immediately and unblocks nd2
  const res = access.panel("1001", { action: "auto-update", id: "nd2", enabled: false });
  assert.equal(res.node.autoUpdate, false);
  assert.equal(access.autoUpdateEnabled("nd2"), false);
  assert.equal(updates.status("nd2").phase, "idle");
  assert.equal(updates.blocked("nd2"), false);

  rel();
  await setImmediate();
  updates.close();
  db.close();
});
