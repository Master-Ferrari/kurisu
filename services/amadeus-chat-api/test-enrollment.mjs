import assert from "node:assert/strict";
import { test } from "node:test";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createChatApiServer } from "./server.mjs";
import { createRelay } from "../kurisu-relay/relay.mjs";

test("admin invitations, HTTPS bridge via relay, persistence, revocation and account isolation", { timeout: 15000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "enroll-"));
  const admin = "12345", owner = "54321", internalKey = "a".repeat(48);
  const opts = {
    internalKey, openclawDir: root, dbPath: path.join(root, "core.db"), enableTelegramPoller: false,
    openclawConfig: {
      channels: { telegram: { allowFrom: [admin, owner] } },
      bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: admin } } }],
    },
    adminMetaPath: path.join(root, "meta.json"), vmOpts: { userBase: root },
    codexEngine: {}, agyEngine: {},
  };
  fs.writeFileSync(opts.adminMetaPath, JSON.stringify({ [owner]: { agy: true, codex: true } }));
  let app = createChatApiServer(opts);
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const url = "http://127.0.0.1:" + app.server.address().port;
  const { publicApi } = createRelay({ dataDir: root, adminKey: "b".repeat(48), chatApiKey: internalKey,
    chatApiPort: app.server.address().port });
  publicApi.listen(0, "127.0.0.1");
  await once(publicApi, "listening");
  const relay = "http://127.0.0.1:" + publicApi.address().port;
  t.after(() => {
    publicApi.closeAllConnections();
    publicApi.close();
    app.shutdown();
    app.server.closeAllConnections();
    app.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const manage = async (action, id, status = 200, actor = admin) => {
    const r = await fetch(url + "/admin/api/nodes", { method: "POST",
      headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": actor, "content-type": "application/json" },
      body: JSON.stringify({ owner, action, id }) });
    const data = await r.json();
    assert.equal(r.status, status, data.error);
    return data;
  };
  await manage("issue", null, 403, owner);
  const { invitation, nodes } = await manage("issue");
  assert.equal(nodes[0].id, "nd2");
  assert.equal(app.nodes.list(owner).length, 1);
  const key = randomBytes(32).toString("base64url");
  const pair = (link, secret) => fetch(relay + "/app/node/v4/pair", { method: "POST",
    body: JSON.stringify({ token: new URL(link).hash.slice(1), key: secret }) });
  const expired = await manage("issue");
  app.db.rawDb.exec("UPDATE node_enrollments SET expires=0 WHERE num=3");
  assert.equal((await pair(expired.invitation, key)).status, 403);
  assert.deepEqual(await (await pair(invitation, key)).json(), { owner, id: "nd2" });
  assert.equal((await pair(invitation, key)).status, 200);
  assert.equal((await pair(invitation, randomBytes(32).toString("base64url"))).status, 403);
  const stored = JSON.stringify(app.db.rawDb.prepare("SELECT * FROM node_enrollments").all());
  assert.ok(!stored.includes(key) && !stored.includes(new URL(invitation).hash.slice(1)));
  assert.equal((await manage("list")).invitation, undefined);
  const connect = () => fetch(relay + "/app/node/v4/connect", { method: "POST", headers: { authorization: "Bearer " + key } });
  const stream = await connect();
  assert.equal(stream.status, 200);
  assert.equal((await connect()).status, 409);
  const session = stream.headers.get("x-node-session");
  const send = (seq, body) => fetch(relay + "/app/node/v4/data", { method: "POST", body,
    headers: { authorization: "Bearer " + session, "x-node-sequence": String(seq) } });
  const hello = JSON.stringify({ id: "hello", method: "hello", args: { id: "nd2", engines: ["agy"] } }) + "\n";
  assert.equal((await send(0, hello.slice(0, 10))).status, 204);
  assert.equal((await send(0, "bad")).status, 409);
  assert.equal((await send(1, hello.slice(10))).status, 204);
  const reader = stream.body.getReader();
  let result = "";
  while (!result.trim()) result += Buffer.from((await reader.read()).value).toString();
  assert.deepEqual(JSON.parse(result), { id: "hello", value: true });
  assert.deepEqual(app.nodes.lookup(owner, "nd2"), { id: "nd2", online: true, engines: ["agy"] });
  assert.throws(() => app.nodes.lookup(admin, "nd2"), /нет доступа/);
  assert.equal((await manage("list")).nodes[0].online, true);
  await manage("revoke", "nd2");
  assert.equal((await reader.read()).done, true);
  assert.equal((await send(2, "\n")).status, 403);
  assert.equal((await connect()).status, 403);
  assert.equal((await pair(invitation, key)).status, 403);
  const next = await manage("issue");
  assert.equal(next.nodes[0].id, "nd4");
  assert.equal((await pair(next.invitation, key)).status, 200);
  app.shutdown();
  app.server.close();
  app = createChatApiServer(opts);
  assert.throws(() => app.nodes.lookup(owner, "nd2"));
  assert.equal(app.nodes.lookup(owner, "nd4").online, false);
  app.nodes.enrollment.revokeOwner(owner);
  assert.throws(() => app.nodes.lookup(owner, "nd4"));
});
