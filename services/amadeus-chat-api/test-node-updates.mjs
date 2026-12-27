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

test("switching timeout transitions to failed with error and unblocks turn queue instead of hanging offline", async () => {
  const logs = [];
  const route = {
    link: {
      version: 100,
      async call(method, args) {
        assert.equal(method, "update");
        assert.equal(args.action, "apply");
        // Node disconnects to restart, but never comes back within timeout
        route.link = null;
        return "switching";
      },
    },
  };
  const routes = new Map([["nd2", route]]);
  const updates = createNodeUpdates(routes, () => new Promise(r => setTimeout(r, 10)), {
    switchTimeoutMs: 35,
    log: (msg) => logs.push(msg),
  });
  updates.configure({
    getHubRelease: async () => ({ version: 102, bytes: Buffer.from("bundle-v102") }),
    getUpdateMode: () => "fast",
    isNodeAutoUpdateEnabled: () => true,
  });
  const pool = createTurnPool(session => !updates.blocked(session.nodeId));
  updates.bind(pool);

  const rel = pool.claim({ key: "t1", nodeId: "nd2" });
  await updates.syncFromHub();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(updates.status("nd2").phase, "draining");
  assert.equal(updates.blocked("nd2"), true);

  let resumed = false;
  const queued = pool.reserve({ key: "t2", nodeId: "nd2" }, new AbortController().signal, () => { resumed = true; });
  rel();

  // Wait for switchTimeoutMs to fire and unblock the queue
  for (let i = 0; i < 40 && updates.status("nd2").phase !== "failed"; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  const st = updates.status("nd2");
  assert.equal(st.phase, "failed");
  assert.equal(st.error, "нода не вернулась после перезапуска");
  assert.equal(st.fromVersion, 100);
  assert.equal(st.target, 102);
  assert.equal(st.hubVersion, 102);
  assert.ok(st.updatedAt > 0);
  assert.equal(updates.blocked("nd2"), false, "failed phase must NOT keep node blocked");

  // Queued turn must be dispatched once failed unblocks the node
  await queued;
  assert.equal(resumed, true);

  // When node returns later, manual retry can start cleanly (not stuck in running=true)
  route.link = {
    version: 100,
    async call(method, args) {
      route.link = { version: args.target };
      return "switching";
    },
  };
  updates.request("nd2", "fast", { manual: true });
  for (let i = 0; i < 40 && updates.status("nd2").phase !== "updated"; i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(updates.status("nd2").phase, "updated");
  assert.ok(logs.some(l => l.includes("[node-update] nd2 v100 -> v102: failed (нода не вернулась после перезапуска)")));
  assert.ok(logs.some(l => l.includes("[node-update] nd2 v100 -> v102: updated")));
  updates.close();
});

test("pre-stage, rollback handling, and manual forceStage retry after rollback", async () => {
  const fakeBundle = Buffer.from("signed-bundle-v106");
  const calls = [];
  let high = 104;
  let staged = 0;
  let failNextTrial = true;

  function makeLink(version) {
    return {
      version,
      supportsStage: true,
      async call(method, args) {
        assert.equal(method, "update");
        calls.push(args);
        if (args.action === "stage") {
          const floor = args.force || args.forceStage ? version : Math.max(high, version);
          if (args.target <= floor) return 0;
          staged = args.target;
          return staged;
        }
        if (args.action === "apply") {
          assert.equal(args.bundle, undefined, "pre-staged update should not resend bundle on apply");
          assert.equal(staged, args.target);
          high = Math.max(high, args.target);
          staged = 0;
          if (failNextTrial) {
            failNextTrial = false;
            route.link = makeLink(version); // rolled back to 104
          } else {
            route.link = makeLink(args.target); // upgraded to 106
          }
          return "switching";
        }
        throw Error("unknown action");
      },
    };
  }

  const route = { link: makeLink(104) };
  const updates = createNodeUpdates(new Map([["nd1", route]]), () => setImmediate(), { log: null });
  updates.configure({
    getHubRelease: async () => ({ version: 106, bytes: fakeBundle }),
    getUpdateMode: () => "fast",
    isNodeAutoUpdateEnabled: () => true,
  });
  const pool = createTurnPool(session => !updates.blocked(session.nodeId));
  updates.bind(pool);

  // First attempt: auto-update pre-stages, applies, then rolls back
  await updates.syncFromHub();
  for (let i = 0; i < 30 && updates.status("nd1").phase !== "rolled-back"; i++) await setImmediate();
  const afterRollback = updates.status("nd1");
  assert.equal(afterRollback.phase, "rolled-back");
  assert.equal(afterRollback.fromVersion, 104);
  assert.equal(afterRollback.target, 106);
  assert.ok(afterRollback.updatedAt > 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].action, "stage");
  assert.equal(calls[0].forceStage, undefined);
  assert.equal(calls[1].action, "apply");

  // Auto syncFromHub must NOT clobber rolled-back with stage rejected for same target
  await updates.syncFromHub();
  await setImmediate();
  assert.equal(updates.status("nd1").phase, "rolled-back");
  assert.equal(calls.length, 2);

  // Manual retry sends forceStage: true and succeeds despite high === 106
  updates.request("nd1", "fast", { manual: true });
  for (let i = 0; i < 30 && updates.status("nd1").phase !== "updated"; i++) await setImmediate();
  assert.equal(updates.status("nd1").phase, "updated");
  assert.equal(updates.status("nd1").version, 106);
  assert.equal(calls.length, 4);
  assert.equal(calls[2].action, "stage");
  assert.equal(calls[2].force, true);
  assert.equal(calls[2].forceStage, true);
  assert.equal(calls[3].action, "apply");
  assert.equal(calls[3].forceStage, true);
  updates.close();
});

test("node access panel supports nd1 auto-update and manual update-now / update-cancel actions", async () => {
  const db = new DatabaseSync(":memory:");
  const calls = [];
  const route = {
    id: "nd1",
    holder: "1001",
    engines: ["codex", "agy"],
    link: {
      version: 104,
      async call(method, args) {
        calls.push(args);
        route.link = { version: args.target };
        return "switching";
      },
    },
  };
  const routes = new Map([["nd1", route]]);
  const updates = createNodeUpdates(routes, () => setImmediate(), { log: null });
  const access = createNodeAccess({
    db,
    routes,
    adminService: { isAdmin: () => true, getAllowList: () => ["1001"], nodeContacts: () => [] },
    baseOwner: "1001",
    updates,
  });
  updates.configure({
    getHubRelease: async () => ({ version: 106, bytes: Buffer.from("bundle-v106") }),
    getUpdateMode: () => "normal",
    isNodeAutoUpdateEnabled: (id) => access.autoUpdateEnabled(id),
  });
  const pool = createTurnPool(session => !updates.blocked(session.nodeId));
  updates.bind(pool);

  // nd1 auto-update toggle must be allowed (no longer blocked with 400)
  const offRes = access.panel("1001", { action: "auto-update", id: "nd1", enabled: false });
  assert.equal(offRes.node.autoUpdate, false);
  assert.equal(access.autoUpdateEnabled("nd1"), false);

  // Invalid mode rejected with 400
  assert.throws(() => access.panel("1001", { action: "update-now", id: "nd1", mode: "bogus" }), (e) => e.status === 400);

  // Manual update-now works even with autoUpdate=false, starts in normal (waiting) while busy
  const rel = pool.claim({ key: "active-turn", nodeId: "nd1" });
  const startRes = access.panel("1001", { action: "update-now", id: "nd1", mode: "normal" });
  assert.equal(startRes.node.updateStatus.phase, "checking");
  for (let i = 0; i < 20 && updates.status("nd1").phase !== "waiting"; i++) await setImmediate();
  assert.equal(updates.status("nd1").phase, "waiting");
  assert.equal(updates.blocked("nd1"), false);

  // Escalate to fast (draining) via update-now
  access.panel("1001", { action: "update-now", id: "nd1", mode: "fast" });
  for (let i = 0; i < 20 && updates.status("nd1").phase !== "draining"; i++) await setImmediate();
  assert.equal(updates.status("nd1").phase, "draining");
  assert.equal(updates.blocked("nd1"), true);

  // Cancel via update-cancel unblocks immediately
  const cancelRes = access.panel("1001", { action: "update-cancel", id: "nd1" });
  assert.equal(cancelRes.node.updateStatus.phase, "idle");
  assert.equal(updates.blocked("nd1"), false);

  // Manual update-now in hard mode completes immediately
  const aborted = [];
  updates.configure({ abortNodeRuns: (id) => aborted.push(id) });
  access.panel("1001", { action: "update-now", id: "nd1", mode: "hard" });
  for (let i = 0; i < 20 && updates.status("nd1").phase !== "updated"; i++) await setImmediate();
  assert.deepEqual(aborted, ["nd1"]);
  assert.equal(updates.status("nd1").phase, "updated");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].force, true);
  assert.equal(calls[0].forceStage, true);

  rel();
  updates.close();
  db.close();
});

test("legacy pre-Hub nodes below minSupportedVersion report unsupported without looping and failed jobs do not auto-spam on same link", async () => {
  const legacyCalls = [];
  const legacyRoute = {
    link: {
      version: 45,
      supportsStage: true,
      async call(method, args) {
        legacyCalls.push([method, args]);
        throw Error("node update failed");
      },
    },
  };
  let stageAttempts = 0;
  const makeModernLink = (version) => ({
    version,
    supportsStage: true,
    async call(method, args) {
      assert.equal(method, "update");
      if (args.action === "stage") {
        stageAttempts++;
        if (!args.forceStage) return 0; // stage rejected until manual forceStage
        return args.target;
      }
      if (args.action === "apply") {
        modernRoute.link = makeModernLink(args.target);
        return "switching";
      }
      throw Error("unexpected");
    },
  });
  const modernRoute = { link: makeModernLink(108) };
  const routes = new Map([
    ["nd2", legacyRoute],
    ["nd5", modernRoute],
  ]);
  const updates = createNodeUpdates(routes, () => setImmediate(), { log: null });
  updates.configure({
    getHubRelease: async () => ({ version: 109, bytes: Buffer.from("bundle-v109") }),
    getUpdateMode: () => "fast",
    isNodeAutoUpdateEnabled: () => true,
    minSupportedVersion: 100,
  });

  assert.equal(updates.status("nd2").phase, "unsupported");
  assert.equal(updates.status("nd2").error, "ноде нужен новый базовый образ");
  assert.throws(() => updates.request("nd2", "fast", { manual: true }), (e) => e.status === 409);

  await updates.syncFromHub();
  for (let i = 0; i < 20 && updates.status("nd5").phase !== "failed"; i++) await setImmediate();
  assert.equal(legacyCalls.length, 0, "legacy v45 node must never be called");
  assert.equal(updates.status("nd5").phase, "failed");
  assert.equal(updates.status("nd5").error, "stage rejected");
  assert.equal(stageAttempts, 1);

  // Repeated syncFromHub (and even reconnect with same high watermark) must not spam stage rejected
  await updates.syncFromHub();
  modernRoute.link = makeModernLink(108);
  await updates.syncFromHub();
  await setImmediate();
  assert.equal(stageAttempts, 1);

  // Manual update-now forces stage and updates cleanly
  updates.request("nd5", "fast", { manual: true });
  for (let i = 0; i < 30 && updates.status("nd5").phase !== "updated"; i++) await setImmediate();
  assert.equal(updates.status("nd5").phase, "updated");
  assert.equal(updates.status("nd5").version, 109);
  updates.close();
});

