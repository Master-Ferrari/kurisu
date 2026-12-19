import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { generateKeyPairSync } from "node:crypto";
import { createNodeUpdates } from "./node-updates.mjs";
import { createTurnPool } from "./turn-pool.mjs";
import { pack } from "../amadeus-node/docker/pack.mjs";
import { decode } from "../amadeus-node/docker/release.mjs";

test("release verifies before extraction, rejects tampering, foreign keys and traversal", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const sign = extra => pack(1, "a".repeat(40), privateKey, extra);
  const bytes = sign();
  assert.equal(decode(bytes, key).version, 1);
  assert.throws(() => decode(bytes), /signature/);
  const altered = JSON.parse(bytes);
  altered.data = "AAAA" + altered.data.slice(4);
  assert.throws(() => decode(JSON.stringify(altered), key), /signature/);
  assert.throws(() => decode(sign({ "amadeus-node/../bad.js": "bad" }), key), /file/);
});

for (const force of [false, true]) test("node update drains only its own pool, force=" + force, async () => {
  const calls = [];
  const route = { link: { version: 1, async call(method, args) {
    assert.equal(method, "update");
    calls.push(args);
    if (args.action === "check") return 2;
    route.link = { version: 2 };
    return "switching";
  } } };
  const phases = [];
  const updates = createNodeUpdates(new Map([["nd2", route]]), () => setImmediate());
  const pool = createTurnPool(session => !updates.blocked(session.nodeId));
  updates.bind(pool, (id, phase) => phases.push(`${id}:${phase}`));
  const release1 = pool.claim({ key: "1", nodeId: "nd2" });
  const release2 = pool.claim({ key: "2", nodeId: "nd2" });
  updates.request("nd2");
  await setImmediate();
  assert.equal(updates.status("nd2").phase, "draining");
  assert.ok(pool.claim({ key: "3", nodeId: "nd3" }));
  let resumed = false;
  const queued = pool.reserve({ key: "4", nodeId: "nd2" }, new AbortController().signal, () => { resumed = true; });
  release1();
  await setImmediate();
  assert.equal(resumed, false);
  assert.equal(calls.length, 1);
  if (force) updates.request("nd2", true);
  else release2();
  await queued;
  assert.equal(calls[1].force, force);
  assert.equal(updates.status("nd2").phase, "updated");
  assert.equal(resumed, true);
  assert.deepEqual(phases, ["nd2:draining", "nd2:switching", "nd2:updated"]);
  updates.close();
});
