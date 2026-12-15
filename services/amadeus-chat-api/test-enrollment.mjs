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
  const guest = "65432", otherAdmin = "77777";
  let loginCode;
  const opts = {
    baseOwner: admin,
    fetchImpl: async (url, init) => {
      if (url.endsWith("/sendMessage")) loginCode = JSON.parse(init.body).text.match(/<code>(\d+)<\/code>/)?.[1];
      return Response.json({ ok: true, result: {} });
    },
    internalKey, openclawDir: root, dbPath: path.join(root, "core.db"), enableTelegramPoller: false,
    openclawConfig: {
      channels: { telegram: { allowFrom: [admin, owner, guest, otherAdmin], accounts: { default: { botToken: "fixture" } } } },
      bindings: [admin, otherAdmin].map(id => ({ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id } } })),
    },
    adminMetaPath: path.join(root, "meta.json"), vmOpts: { userBase: root },
    codexEngine: {}, agyEngine: {},
  };
  fs.writeFileSync(opts.adminMetaPath, JSON.stringify({ [owner]: { username: "@host", agy: true, codex: true }, [guest]: { codex: false } }));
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
  const request = async (actor, path, body, status = 200) => {
    const r = await fetch(url + path, { method: body ? "POST" : "GET",
      headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": actor, "content-type": "application/json" },
      body: JSON.stringify(body) });
    const data = await r.json();
    assert.equal(r.status, status, path + " " + JSON.stringify(data));
    return data;
  };
  const access = (actor, body, status) => request(actor, "/admin/api/node-access", body, status);
  const rename = (actor, id, name, status) => access(actor, { action: "rename", id, name }, status);
  for (const name of ["", "ab", "abcd", "nd1", "a b", "юbc", "a-b", "🧡a", ["abc"], 123, undefined]) {
    await rename(admin, "nd1", name, 400);
  }
  assert.equal((await rename(admin, "nd1", "КЁТ")).node.name, "кёт");
  assert.equal((await rename(admin, "nd1", "кёт")).node.name, "кёт");
  assert.equal((await rename(admin, "nd1", null)).node.name, undefined);
  assert.equal((await rename(admin, "nd1", "Sun")).node.name, "sun");
  const baseGrant = { action: "grant", id: "nd1", target: guest, engine: "codex", enabled: true };
  assert.equal((await access(admin, { action: "list" })).nodes[0].delegated, false);
  await access(otherAdmin, baseGrant, 403);
  await request(otherAdmin, "/admin/api/users/upsert", { id: guest, codex: true }, 403);
  await request(otherAdmin, "/admin/api/tokens/issue", { id: admin }, 403);
  await access(admin, baseGrant);
  assert.deepEqual(app.nodes.lookup(guest, "nd1").engines, ["codex"]);
  await access(admin, { action: "delegate", id: "nd1", enabled: true });
  await rename(otherAdmin, "nd1", "sky", 403);
  await rename(otherAdmin, "nd1", null, 403);
  await access(otherAdmin, { ...baseGrant, enabled: false });
  await access(admin, { action: "delegate", id: "nd1", enabled: false });
  await access(otherAdmin, baseGrant, 403);
  assert.deepEqual(app.nodes.list(guest), []);
  await request(owner, "/admin/auth/request-code", { target: "@host" }, 403);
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
  const hello = JSON.stringify({ id: "hello", method: "hello", args: { id: "nd2", engines: ["agy"], shared: true } }) + "\n";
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
  await request(owner, "/admin/auth/request-code", { target: "@host" });
  assert.ok(loginCode);
  const login = await fetch(relay + "/admin/auth/verify-code", { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ target: "@host", code: loginCode }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const panel = path => fetch(relay + "/admin/api/" + path, { headers: { cookie } });
  const me = await (await panel("check")).json();
  assert.equal((await panel("users")).status, 403);
  assert.equal(me.admin, false);
  assert.equal(me.nodeOwner, true);
  await request(owner, "/admin/api/users", undefined, 403);
  await request(owner, "/admin/api/users/upsert", { id: owner, admin: true }, 403);
  await request(owner, "/admin/api/tokens/issue", { id: admin }, 403);
  await access(owner, baseGrant, 403);
  await access(guest, { action: "list" }, 403);
  assert.deepEqual((await access(owner, { action: "list" })).nodes.map(n => n.id), ["nd2"]);
  const grant = { ...baseGrant, id: "nd2", engine: "agy" };
  const delegate = { action: "delegate", id: "nd2", enabled: true };
  await access(admin, grant, 403);
  await access(admin, delegate, 403);
  await access(owner, { ...grant, target: owner }, 400);
  await access(owner, { ...grant, engine: "codex" }, 400);
  await access(owner, { ...grant, enabled: "false" }, 400);
  const response = await access(owner, grant);
  assert.deepEqual(Object.keys(response.users[0]).sort(), ["engines", "id", "username"]);
  assert.deepEqual(app.nodes.list(guest), [{ id: "nd2", online: true, engines: ["agy"] }]);
  const route = { owner: guest, nodeId: "nd2", engine: "agy" };
  assert.ok(app.nodes.resolve(route));
  assert.throws(() => app.nodes.resolve({ ...route, engine: "codex" }), /недоступен/);
  await access(owner, delegate);
  await access(admin, { ...delegate, enabled: false }, 403);
  await rename(admin, "nd2", "sky", 403);
  await rename(guest, "nd2", "sky", 403);
  await rename(owner, "nd2", "ЛЁД");
  await rename(owner, "nd2", "SUN", 409);
  assert.equal((await access(admin, { action: "get", id: "nd2" })).node.name, "лёд");
  assert.equal((await manage("list")).nodes[0].name, "лёд");
  assert.deepEqual((await request(guest, "/app/api/nodes")).nodes,
    [{ id: "nd2", name: "лёд", online: true, engines: ["agy"] }]);
  assert.ok(app.nodes.resolve(route));
  assert.throws(() => app.nodes.resolve({ ...route, nodeId: "лёд" }), /нет доступа/);
  await access(admin, { ...grant, enabled: false });
  assert.throws(() => app.nodes.resolve(route), /нет доступа/);
  await access(owner, { ...delegate, enabled: false });
  await access(admin, grant, 403);
  await access(owner, grant);
  await request(owner, "/admin/auth/request-code", { target: "@host" });
  await manage("revoke", "nd2");
  await request(owner, "/admin/auth/verify-code", { target: "@host", code: loginCode }, 403);
  assert.equal((await panel("check")).status, 403);
  assert.deepEqual(app.nodes.list(guest), []);
  assert.equal((await reader.read()).done, true);
  assert.equal((await send(2, "\n")).status, 403);
  assert.equal((await connect()).status, 403);
  assert.equal((await pair(invitation, key)).status, 403);
  const next = await manage("issue");
  assert.equal(next.nodes[0].id, "nd4");
  assert.equal((await pair(next.invitation, key)).status, 200);
  // An offline owner can reuse a name released by permanent revocation.
  await rename(owner, "nd4", "лёд");
  await access(owner, { ...delegate, id: "nd4" });
  await access(owner, { ...grant, id: "nd4" });
  // First-generation Docker links remain usable by their owner only.
  const legacy = await connect();
  const legacyHello = JSON.stringify({ id: "old", method: "hello", args: { id: "nd4", engines: ["agy"] } }) + "\n";
  const sent = await fetch(relay + "/app/node/v4/data", { method: "POST", body: legacyHello,
    headers: { authorization: "Bearer " + legacy.headers.get("x-node-session"), "x-node-sequence": "0" } });
  assert.equal(sent.status, 204);
  await legacy.body.getReader().read();
  assert.equal(app.nodes.lookup(owner, "nd4").online, true);
  assert.equal(app.nodes.lookup(guest, "nd4").online, false);
  assert.throws(() => app.nodes.resolve({ ...route, nodeId: "nd4" }), /недоступна/);
  assert.equal((await access(owner, { action: "get", id: "nd4" })).node.upgrade, true);
  app.shutdown();
  app.server.close();
  app = createChatApiServer(opts);
  assert.throws(() => app.nodes.lookup(owner, "nd2"));
  assert.equal(app.nodes.lookup(owner, "nd4").online, false);
  assert.equal(app.nodes.lookup(guest, "nd4").name, "лёд");
  assert.equal(app.nodes.lookup(admin, "nd1").name, "sun");
  assert.deepEqual(app.nodes.lookup(guest, "nd4").engines, ["agy"]);
  assert.equal(app.nodes.access.canManage(otherAdmin, "nd4"), true);
  app.nodes.enrollment.suspend(guest);
  assert.throws(() => app.nodes.lookup(guest, "nd4"));
  app.nodes.enrollment.revokeOwner(owner);
  assert.equal(app.nodes.access.canManage(otherAdmin, "nd4"), false);
  assert.throws(() => app.nodes.lookup(owner, "nd4"));
});
