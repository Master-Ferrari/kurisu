import vm from "node:vm";
import { textWidth, fitText, wrapWords } from "./public/framemono/grid.js";
import {
  NODE_STATS_USER_COLORS,
  buildLimitChartPlot as buildSharedLimitChartPlot,
  nodeChartEngines,
  poolDisplayLabel,
} from "./public/modules/limit-chart.js";
import {
  ROUTING_TAB_ID,
  createRoutingState,
  buildRoutingTabItems,
} from "./public/modules/admin-routing.js";
import * as adminAuthMod from "./public/modules/admin-auth.js";
import { createTurnPool, hasRoom, roomKind } from "./turn-pool.mjs";
import { AgyProcessQueue } from "./agy-process-queue.mjs";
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
  const limit = { action: "limit", id: "nd1", engine: "codex", personal: 2, shared: 0 };
  await request(admin, "/admin/api/users/upsert", { id: guest, codex: true }, 403);
  await access(otherAdmin, limit, 403);
  for (const personal of [-1, 0, 1.5, "2", 100, null]) await access(admin, { ...limit, personal }, 400);
  for (const total of [0, -1, 1.5, "8", 100]) await access(admin, { ...limit, total }, 400);
  assert.deepEqual((await access(admin, { ...limit, shared: 4, total: 8 })).node.limits,
    { agy: { personal: 1, shared: 3 }, codex: { personal: 2, shared: 4, total: 8 }, claude: null });
  assert.deepEqual((await access(admin, limit)).node.limits, { agy: { personal: 1, shared: 3 }, codex: { personal: 2, shared: 0 }, claude: null });
  assert.deepEqual((await access(admin, { ...limit, shared: 4, total: 8 })).node.limits.codex, { personal: 2, shared: 4, total: 8 });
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
  assert.deepEqual(app.nodes.lookup(owner, "nd2"), { id: "nd2", online: true, engines: ["agy"], mine: true });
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
  assert.deepEqual(app.nodes.list(guest), [{ id: "nd2", online: true, engines: ["agy"], mine: false }]);
  const route = { owner: guest, nodeId: "nd2", engine: "agy" };
  assert.ok(app.nodes.resolve(route));
  assert.throws(() => app.nodes.resolve({ ...route, engine: "codex" }), /недоступен/);
  const remoteLimit = { ...limit, id: "nd2", engine: "agy", personal: 0, shared: 2 };
  await access(admin, remoteLimit, 403);
  await access(owner, delegate);
  await access(admin, remoteLimit);
  assert.deepEqual((await access(owner, { action: "get", id: "nd2" })).node.limits.agy, { personal: 0, shared: 2 });
  assert.deepEqual((await access(admin, { action: "get", id: "nd1" })).node.limits.agy, { personal: 1, shared: 3 });
  await access(admin, { ...delegate, enabled: false }, 403);
  await rename(admin, "nd2", "sky", 403);
  await rename(guest, "nd2", "sky", 403);
  await rename(owner, "nd2", "ЛЁД");
  await rename(owner, "nd2", "SUN", 409);
  assert.equal((await access(admin, { action: "get", id: "nd2" })).node.name, "лёд");
  assert.equal((await manage("list")).nodes[0].name, "лёд");
  assert.deepEqual((await request(guest, "/app/api/nodes")).nodes,
    [{ id: "nd2", name: "лёд", online: true, engines: ["agy"], mine: false }]);
  assert.ok(app.nodes.resolve(route));
  assert.throws(() => app.nodes.resolve({ ...route, nodeId: "лёд" }), /нет доступа/);
  await access(admin, { ...grant, enabled: false });
  assert.throws(() => app.nodes.resolve(route), /нет доступа/);
  await access(owner, { ...delegate, enabled: false });
  await access(admin, grant, 403);
  await access(owner, grant);
  await request(owner, "/admin/auth/request-code", { target: "@host" });
  await access(admin, remoteLimit, 403);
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
  assert.deepEqual({ ...app.nodes.access.concurrency("nd1", "codex") }, { personal: 2, shared: 4, total: 8 });
  assert.equal(app.nodes.access.panel(admin, { ...limit, personal: null, shared: null, total: null }).node.limits.codex, null);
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

test("personal slots, shared overflow, cancellation and live node limits", async () => {
  const limits = { personal: 1, shared: 3 };
  const pool = createTurnPool((s, running) => hasRoom(s, running, limits));
  const session = (key, owner = "a", nodeId = "nd1", engine = "agy") => ({ key, owner, nodeId, engine });
  const first = pool.claim(session(1));
  for (const key of [2, 3, 4]) assert.ok(pool.claim(session(key)));
  assert.equal(pool.claim(session(5)), null);
  const cancel = new AbortController();
  const waiting = pool.reserve(session(5), cancel.signal, () => assert.fail("cancelled"));
  assert.ok(pool.claim(session(6, "b")));
  assert.equal(pool.claim(session(7, "b")), null);
  assert.ok(pool.claim(session(8, "a", "nd2")));
  assert.ok(pool.claim(session(9, "a", "nd1", "codex")));
  cancel.abort();
  await assert.rejects(waiting, { name: "AbortError" });
  const starts = [];
  const more = key => pool.reserve(session(key), new AbortController().signal, () => starts.push(key));
  const p = more(10);
  limits.shared = 2;
  first();
  await Promise.resolve();
  assert.deepEqual(starts, []);
  limits.shared = 3;
  pool.dispatch();
  await p;
  assert.deepEqual(starts, [10]);
});

test("total limit cuts shared pool first and prioritizes personal slots in queue", async () => {
  const limits = { personal: 2, shared: 4, total: 8 };
  const pool = createTurnPool((s, running) => roomKind(s, running, limits));
  const session = (key, owner, nodeId = "nd1", engine = "codex") => ({ key, owner, nodeId, engine });

  // Alice fills 2 personal + 4 shared (6 total); Bob fills 2 personal (8 total = cap).
  const aliceReleases = [];
  for (let i = 1; i <= 6; i++) aliceReleases.push(pool.claim(session("a" + i, "a")));
  assert.ok(aliceReleases.every(Boolean));
  assert.equal(pool.claim(session("a7", "a")), null); // shared pool full (4/4)
  const b1 = pool.claim(session("b1", "b"));
  const b2 = pool.claim(session("b2", "b"));
  assert.ok(b1 && b2);
  assert.equal(pool.claim(session("c1", "c")), null); // total cap reached (8/8)

  // Other engine/node are unaffected by nd1/codex total cap.
  const otherEng = pool.claim(session("other-eng", "c", "nd1", "agy"));
  const otherNode = pool.claim(session("other-node", "c", "nd2", "codex"));
  assert.ok(otherEng && otherNode);
  otherEng();
  otherNode();

  // Queue shared requests FIRST, then personal requests AFTER them.
  const started = [];
  const gates = new Map();
  const enqueue = (key, owner) => {
    const gate = Promise.withResolvers();
    gates.set(key, gate);
    return pool.reserve(session(key, owner), new AbortController().signal, () => {
      started.push(key);
      return gate.promise;
    });
  };
  const qA7 = enqueue("a7", "a"); // shared (queued 1st)
  const qB3 = enqueue("b3", "b"); // shared (queued 2nd)
  const qC1 = enqueue("c1", "c"); // personal (queued 3rd)
  const qC2 = enqueue("c2", "c"); // personal (queued 4th)
  const qD1 = enqueue("d1", "d"); // personal (queued 5th)
  const qD2 = enqueue("d2", "d"); // personal (queued 6th)
  const qE1 = enqueue("e1", "e"); // personal (queued 7th)
  const qF1 = enqueue("f1", "f"); // personal (queued 8th)

  // Releasing Alice's 4 shared turns hands all 4 slots to Carol & Dave's personal slots
  // instead of Alice/Bob's earlier-queued shared requests: shared pool shrinks 4 -> 0.
  aliceReleases[5]();
  aliceReleases[4]();
  aliceReleases[3]();
  aliceReleases[2]();
  await Promise.resolve();
  assert.deepEqual(started, ["c1", "c2", "d1", "d2"]);

  // Now 8 personal slots are active (a:2, b:2, c:2, d:2). Releasing Dave's personal turns
  // keeps Alice & Bob at 2 personal (so a7/b3 remain shared) and serves queued personal
  // requests (e1, f1) in FIFO order before shared (a7, b3).
  gates.get("d1").resolve();
  await qD1;
  assert.deepEqual(started, ["c1", "c2", "d1", "d2", "e1"]);
  gates.get("d2").resolve();
  await qD2;
  assert.deepEqual(started, ["c1", "c2", "d1", "d2", "e1", "f1"]);

  // Once no personal requests remain queued, freeing a slot serves shared requests in FIFO order.
  gates.get("f1").resolve();
  await qF1;
  assert.deepEqual(started, ["c1", "c2", "d1", "d2", "e1", "f1", "a7"]);

  // Raising total cap live wakes the remaining shared turn immediately.
  limits.total = 9;
  pool.dispatch();
  await Promise.resolve();
  assert.deepEqual(started, ["c1", "c2", "d1", "d2", "e1", "f1", "a7", "b3"]);

  b1();
  b2();
  aliceReleases[1]();
  aliceReleases[0]();
  for (const gate of gates.values()) gate.resolve();
  await Promise.all([qA7, qB3, qC1, qC2, qD1, qD2, qE1, qF1]);
});

test("Core reservations can run five concurrent AGY slots with distinct locks", { timeout: 5000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-slots-"));
  const queue = new AgyProcessQueue(path.join(dir, "lock"), 3);
  const ready = Promise.withResolvers();
  const finish = Promise.withResolvers();
  t.after(async () => {
    finish.resolve();
    await queue.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let count = 0;
  const jobs = Array.from({ length: 5 }, (_, i) => queue.submit(() => {
    if (++count === 5) ready.resolve();
    return finish.promise;
  }, null, "k" + i, true));
  await ready.promise;
  assert.equal(fs.readdirSync(dir).length, 5);
  finish.resolve();
  await Promise.all(jobs);
});

test("admin tabs keep engine grants out of Core and support node-only managers", () => {
  const source = fs.readFileSync(new URL("./public/admin.js", import.meta.url), "utf8");
  const context = {
    textWidth, fitText, wrapWords: (t) => [String(t)], NODE_STATS_USER_COLORS, buildSharedLimitChartPlot, nodeChartEngines, poolDisplayLabel, ROUTING_TAB_ID, createRoutingState, buildRoutingTabItems, ...adminAuthMod, CELL_W: 10, CELL_H: 15, FONT_SIZE: 14, DEFAULT_FONT_SIZE: 14, FONT_SIZES: [14, 15, 16],
    MONO_FONTS: [{}], THEMES: [{ palette: { green: "green", muted: "muted", line: "line", foreground: "fg", background: "bg", dim: "dim", light: "light", amber: "amber" } }],
    FONT_FAMILY_PREF_KEY: "", FONT_SIZE_PREF_KEY: "", THEME_PREF_KEY: "",
    FrameMono: class { mount() { return this; } render() {} setMetricsAndGrid() {} getNode() {} },
    document: { documentElement: { style: { setProperty() {} } }, querySelector() {} },
    location: { pathname: "/admin" },
    window: { innerWidth: 1500, innerHeight: 700, addEventListener() {} },
  };
  const { state, buildMainItems } = vm.runInNewContext(
    source.slice(source.indexOf("function loadAdminPref"), source.lastIndexOf("init();")) + "({ state, buildMainItems })", context);
  const allItems = (list) => list.flatMap(i => [i, ...(i.items ? allItems(i.items) : [])]);
  const node = { id: "nd1", owner: "a", mine: true, online: true, engines: ["agy", "codex"],
    limits: { agy: { personal: 1, shared: 3 }, codex: null } };
  assert.equal(state.fontSize, 15);
  for (const cols of [30, 36, 60, 90, 108]) {
    Object.assign(state, { cols, rows: 32, me: { admin: true, owner: "a", username: "@a" }, authed: true, authChecking: false,
      users: [{ id: "a", username: "@a", allowed: true, note: "important note" }, { id: "b", username: "@b", allowed: true }],
      managed: [node], tab: null, modal: null });
    const core = buildMainItems();
    const flatCore = allItems(core);
    assert.ok(flatCore.some(i => i.id === "tab-core"));
    assert.ok(flatCore.some(i => i.id === "btn-reg-node"));
    assert.ok(flatCore.some(i => i.id === "tb-tg"));
    assert.equal(flatCore.find(i => i.id === "tb-brand")?.text, "Kurisu");
    assert.equal(core.find(i => i.id === "box-main")?.y, 3);
    assert.ok(flatCore.some(i => i.id === "ft-fs-minus") && flatCore.some(i => i.id === "ft-out"));
    assert.doesNotMatch(JSON.stringify(core), /agy|cdx|codex|показано|три буквы/);
    const coreBoxW = core.find(i => i.id === "box-main").width;
    assert.equal(coreBoxW, cols);
    if (cols >= 90) {
      assert.equal(flatCore.find(i => i.id === "btn-sort").text, "[сортировка: активность]");
      assert.ok(flatCore.some(i => i.id === "u-note-a"));
      assert.ok(flatCore.some(i => i.id === "u-sep-a"));
      flatCore.find(i => i.id === "u-note-a").onActivate();
      const noteModal = buildMainItems().at(-1);
      assert.equal(noteModal.scrimTopRows, 0);
      assert.ok(noteModal.items.some(i => i.id === "un-save"));
      state.modal = null;
      flatCore.find(i => i.id === "u-open-a").onActivate();
      const detailStats = buildMainItems().at(-1);
      detailStats.items.find(i => i.id === "ud-tab-stats").onActivate();
      const statsModal = buildMainItems().at(-1);
      assert.ok(statsModal.items.some(i => i.id === "ud-tokens"));
      assert.ok(!statsModal.items.some(i => i.id === "ud-scroll"));
      assert.doesNotMatch(JSON.stringify(statsModal), /последние диалоги/);
      state.modal = null;
      state.accessRequests = [
        { id: "req_1", scope: "app", username: "@newbie", telegramId: "999", display: "@newbie (ID: 999)", createdAt: Date.now() },
      ];
      const withReqs = allItems(buildMainItems());
      const reqBtn = withReqs.find(i => i.id === "tb-requests");
      assert.ok(reqBtn);
      assert.equal(reqBtn.color, "green");
      reqBtn.onActivate();
      const reqModal = buildMainItems().at(-1);
      const reqModalFlat = allItems([reqModal]);
      assert.ok(reqModalFlat.some(i => i.id === "ar-approve-req_1"));
      assert.ok(reqModalFlat.some(i => i.id === "ar-deny-req_1"));
      state.accessRequests = [];
      state.modal = null;
    }
    state.tab = node.id;
    state.panel = { node: { ...node, defaultEngines: ["codex"] }, users: [{ id: "a", username: "@a", engines: ["agy"] }, { id: "b", username: "@b", engines: ["agy"] }] };
    const nodeItemsAdmin = buildMainItems();
    const flatNodeAdmin = allItems(nodeItemsAdmin);
    assert.equal(nodeItemsAdmin.find(i => i.id === "box-main").width, coreBoxW);
    assert.doesNotMatch(JSON.stringify(nodeItemsAdmin), /три буквы/);
    assert.ok(flatNodeAdmin.some(i => i.id === "user-search"));
    assert.ok(flatNodeAdmin.some(i => i.id === "btn-sort"));
    assert.ok(flatNodeAdmin.some(i => i.id === "default-grant-codex"));
    assert.ok(flatNodeAdmin.some(i => i.id === "default-grant-agy"));
    assert.ok(flatNodeAdmin.some(i => i.id === "u-open-a"));
    assert.equal(flatNodeAdmin.find(i => i.id === "cfg-name-val")?.text, "nd1");
    assert.equal(flatNodeAdmin.find(i => i.id === "node-name-edit")?.text, "[изменить]");
    assert.ok(!flatNodeAdmin.some(i => i.id === "node-name"));
    if (cols >= 60) {
      assert.equal(flatNodeAdmin.find(i => i.id === "th-user").x, flatCore.find(i => i.id === "th-user").x);
      assert.equal(flatNodeAdmin.find(i => i.id === "th-id").x, flatCore.find(i => i.id === "th-id").x);
      assert.equal(flatNodeAdmin.find(i => i.id === "u-open-a").x, flatCore.find(i => i.id === "u-open-a").x);
      assert.equal(flatNodeAdmin.find(i => i.id === "u-note-a").x, flatCore.find(i => i.id === "u-note-a").x);
      assert.equal(flatNodeAdmin.find(i => i.id === "u-id-a").x, flatCore.find(i => i.id === "u-id-a").x);
    }
    if (cols >= 90) {
      // Search by note persists and filters users on node tabs identically to CORE
      state.search = "important";
      const searchedNode = allItems(buildMainItems());
      assert.ok(searchedNode.some(i => i.id === "u-open-a"));
      assert.ok(!searchedNode.some(i => i.id === "u-open-b"));
      state.search = "";
      // CORE defaults button opens defaults modal
      state.tab = null;
      const coreBtns = allItems(buildMainItems());
      coreBtns.find(i => i.id === "cfg-core-defaults").onActivate();
      const defModal = buildMainItems().at(-1);
      assert.ok(defModal.items.some(i => i.id === "cd-save"));
      assert.ok(defModal.items.some(i => i.id === "cd-exec"));
      assert.ok(defModal.items.some(i => i.id === "cd-quota"));
      state.modal = null;
      state.tab = node.id;
      // Delegate button combines label and status without redundant bottom hint
      if (cols >= 108) {
        const delItems = allItems(buildMainItems());
        assert.equal(delItems.find(i => i.id === "cfg-del-lbl")?.text, "управление");
        assert.equal(delItems.find(i => i.id === "access-delegate")?.text, "[только владелец]");
        assert.equal(delItems.find(i => i.id === "cfg-hint"), undefined);
        state.panel.node = { ...state.panel.node, delegated: true };
        const delOnItems = allItems(buildMainItems());
        assert.equal(delOnItems.find(i => i.id === "access-delegate")?.text, "[владелец и админы]");
        assert.equal(delOnItems.find(i => i.id === "cfg-hint"), undefined);
        state.panel.node = { ...state.panel.node, delegated: false };
      }
    }
    state.me.admin = false;
    const items = buildMainItems();
    const flatNode = allItems(items);
    assert.ok(!flatNode.some(i => i.id === "tab-core"));
    assert.ok(items.find(i => i.id === "scroll-users").items.some(i => i.id === "grant-agy-b"));
    items.find(i => i.id === "limit-codex").onActivate();
    const limModal = buildMainItems().at(-1);
    assert.ok(limModal.items.some(i => i.id === "limit-save"));
    assert.ok(limModal.items.some(i => i.id === "limit-input-total" && i.value === ""));
    state.modal = null;
    state.panel.node = { ...state.panel.node, limits: { ...state.panel.node.limits, codex: { personal: 2, shared: 4, total: 8 } } };
    const cappedBtn = buildMainItems().find(i => i.id === "limit-codex");
    assert.match(cappedBtn.text, /^\[2 ?\+ ?4 ?≤ ?8\]$/);
    cappedBtn.onActivate();
    assert.ok(buildMainItems().at(-1).items.some(i => i.id === "limit-input-total" && i.value === "8"));
    state.panel.node = { ...state.panel.node, limits: node.limits };
    state.modal = null;
    items.find(i => i.id === "node-name-edit").onActivate();
    const renameModal = buildMainItems().at(-1);
    assert.ok(renameModal.items.some(i => i.id === "node-rename-input"));
    assert.ok(renameModal.items.some(i => i.id === "nr-save" && i.disabled));
    assert.ok(!renameModal.items.some(i => i.id === "nr-reset"));
    renameModal.items.find(i => i.id === "node-rename-input").onInput("cat");
    assert.ok(buildMainItems().at(-1).items.some(i => i.id === "nr-save" && !i.disabled));
    state.panel.node = { ...state.panel.node, name: "cat" };
    state.modal = null;
    const namedItems = buildMainItems();
    assert.equal(namedItems.find(i => i.id === "cfg-name-val")?.text, "cat");
    namedItems.find(i => i.id === "node-name-edit").onActivate();
    assert.ok(buildMainItems().at(-1).items.some(i => i.id === "nr-reset"));
    state.modal = null;
  }
  // Overflowing tabs produce a horizontal scroll strip on the main island top border with edge buttons (without a scrollbar rail)
  // Register buttons stay fixed as [+ноду] and [+среда]
  Object.assign(state, { cols: 108, rows: 32, me: { admin: true, owner: "a" }, authed: true, authChecking: false,
    users: [{ id: "a", allowed: true }], managed: [node], tab: null, modal: null });
  const regFullItems = buildMainItems();
  const lastTabR = regFullItems.find(i => i.id === "tab-r-nd1");
  const regFull = regFullItems.find(i => i.id === "btn-reg-node");
  const regWs = regFullItems.find(i => i.id === "btn-reg-ws");
  assert.equal(regFull.text, "[+ноду]");
  assert.equal(regWs.text, "[+среда]");
  assert.equal(regFull.x, lastTabR.x + 2);
  assert.ok(regFullItems.some(i => i.id === "tab-__routing__" && i.text === " роутинг авто "));

  const manyNodes = Array.from({ length: 14 }, (_, idx) => ({ id: "nd" + (idx + 1), owner: "a", online: true, engines: ["agy"] }));
  Object.assign(state, { cols: 108, rows: 32, me: { admin: true, owner: "a" }, authed: true, authChecking: false,
    summary: { totalAllowed: 16, totalAdmins: 3, totalExec: 12, totalLimited: 1, totalSessions: 99, totalTokens: 3450000, activeDialogs: 3, activeByEngine: { codex: 2, agy: 1 }, activeByNode: { nd1: 2 } },
    users: [{ id: "a", allowed: true }], managed: manyNodes, tab: null, modal: null });
  const overflowItems = buildMainItems();
  const tabScroll = overflowItems.find(i => i.id === "scroll-tabs");
  const mainBox = overflowItems.find(i => i.id === "box-main");
  assert.ok(tabScroll && tabScroll.axis === "x" && tabScroll.railPosition === "none" && tabScroll.height === 2);
  assert.equal(tabScroll.items.find(i => i.id === "btn-reg-node")?.text, "[+ноду]");
  assert.equal(tabScroll.items.find(i => i.id === "btn-reg-ws")?.text, "[+среда]");
  assert.equal(tabScroll.y + tabScroll.height, mainBox.y);
  assert.ok(overflowItems.some(i => i.id === "tabs-left") && overflowItems.some(i => i.id === "tabs-right"));
  // Summary and settings islands sit below the users island; users island stays vertically pinned across tabs
  const sumBox = overflowItems.find(i => i.id === "box-summary");
  const coreCfgBox = overflowItems.find(i => i.id === "box-config");
  assert.ok(mainBox.y + mainBox.height <= sumBox.y);
  assert.ok(mainBox.y + mainBox.height <= coreCfgBox.y);
  assert.ok(Array.isArray(sumBox.dividers) && sumBox.dividers.length === 1);
  assert.equal(overflowItems.find(i => i.id === "sm-active-v").text, "3");
  assert.ok(overflowItems.find(i => i.id === "sm-active-v").y < sumBox.y + sumBox.dividers[0]);
  assert.ok(overflowItems.find(i => i.id === "sm-allow-v").y > sumBox.y + sumBox.dividers[0]);

  // Node tab renders weekly remaining limits chart with horizontal scrollbar on the divider
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const halfHour = 30 * 60 * 1000;
  const agyResetAt = now + 3 * day;
  const codexResetAt = now + 5 * day;
  state.tab = "nd1";
  state.panel = {
    node,
    users: [{ id: "a", username: "@a", engines: ["codex", "agy"] }],
    limitHistory: {
      nodeId: "nd1",
      bucketMs: halfHour,
      now,
      oldestTs: now - 21 * day,
      engines: {
        codex: [
          { ts: now - 2 * halfHour, pct: 52, resetAt: codexResetAt },
          { ts: now - halfHour, pct: 50, resetAt: codexResetAt },
          { ts: now, pct: 49, resetAt: codexResetAt },
        ],
        agy: [
          { ts: now - 2 * halfHour, pct: 80, resetAt: agyResetAt },
          { ts: now - halfHour, pct: 79, resetAt: agyResetAt },
          { ts: now, pct: 77, resetAt: agyResetAt },
        ],
      },
    },
  };
  const chartView = buildMainItems();
  const nodeMainBox = chartView.find(i => i.id === "box-main");
  const nodeSumBox = chartView.find(i => i.id === "box-summary");
  const cfgBox = chartView.find(i => i.id === "box-config");
  assert.equal(nodeMainBox.y, mainBox.y);
  assert.ok(nodeMainBox.y + nodeMainBox.height <= cfgBox.y);
  assert.equal(nodeSumBox.height, sumBox.height);
  assert.ok(cfgBox.height > nodeSumBox.height);
  const ftPlus = chartView.find(i => i.id === "ft-fs-plus");
  const ftSep = chartView.find(i => i.id === "ft-fs-sep");
  const ftMe = chartView.find(i => i.id === "ft-me");
  assert.ok(ftPlus && ftSep && ftMe);
  assert.equal(ftSep.text, " · ");
  assert.equal(ftPlus.x + 3, ftSep.x);
  assert.equal(ftSep.x + 3, ftMe.x);
  const chartScroll = chartView.find(i => i.id === "scroll-node-chart");
  assert.ok(chartScroll && chartScroll.axis === "x");
  assert.equal(chartScroll.y + chartScroll.height - 1, cfgBox.y + cfgBox.dividers[0]);
  assert.ok(chartScroll.contentCols > chartScroll.width);
  assert.equal(chartView.find(i => i.id === "cfg-y-0").text, "100%");
  assert.equal(chartView.find(i => i.id === "cfg-y-4").text, "  0%");
  assert.equal(chartView.find(i => i.id === "cfg-ya-0").color, "muted");
  assert.equal(chartView.find(i => i.id === "cfg-ya-date").color, "muted");
  assert.equal(chartView.find(i => i.id === "tab-top-core")?.color ?? chartView.find(i => i.id === "scroll-tabs")?.items.find(i => i.id === "tab-top-core")?.color, "muted");
  const legend = chartView.find(i => i.id === "cfg-chart-legend");
  assert.ok(legend && legend.runs.some(r => r.text.includes("codex")) && legend.runs.some(r => r.text.includes("agy")));
  const svgItem = chartScroll.items.find(i => i.id === "ch-svg" && i.type === "image");
  assert.ok(svgItem && svgItem.src.startsWith("data:image/svg+xml;charset=utf-8,"));
  const decodedSvg = decodeURIComponent(svgItem.src.slice("data:image/svg+xml;charset=utf-8,".length));
  const polylines = [...decodedSvg.matchAll(/<polyline[^>]*stroke="([^"]+)"[^>]*points="([^"]+)"/g)];
  assert.equal(polylines.length, 2);
  assert.equal(polylines[0][2].split(" ").length, 3);
  assert.equal(polylines[1][2].split(" ").length, 3);
  // Subtle day ticks (vertical midnight lines + bottom notches) span past + future days
  const dayGrids = [...decodedSvg.matchAll(/<line[^>]*data-kind="day-grid"[^>]*>/g)];
  const dayTicks = [...decodedSvg.matchAll(/<line[^>]*data-kind="day-tick"[^>]*>/g)];
  assert.ok(dayGrids.length >= 28 && dayGrids.length === dayTicks.length);
  // Dashed expected reset markers match each engine's polyline stroke color and appear in future order
  const resetLines = [...decodedSvg.matchAll(/<line[^>]*data-kind="reset-line"[^>]*data-engine="([^"]+)"[^>]*x1="([^"]+)"[^>]*stroke="([^"]+)"[^>]*stroke-dasharray="[^"]+"[^>]*>/g)];
  assert.equal(resetLines.length, 2);
  const codexResetLine = resetLines.find(m => m[1] === "codex");
  const agyResetLine = resetLines.find(m => m[1] === "agy");
  assert.ok(codexResetLine && agyResetLine);
  assert.equal(agyResetLine[3], polylines[0][1]);
  assert.equal(codexResetLine[3], polylines[1][1]);
  const lastCodexX = Number(polylines[1][2].split(" ").at(-1).split(",")[0]);
  assert.ok(Number(agyResetLine[2]) > lastCodexX);
  assert.ok(Number(codexResetLine[2]) > Number(agyResetLine[2]));
  // Overlapping identical resetAt values are separated slightly so both dashed lines stay visible
  state.panel.limitHistory.engines.codex.forEach(p => { p.resetAt = agyResetAt; });
  const sameResetSvg = decodeURIComponent(
    buildMainItems().find(i => i.id === "scroll-node-chart").items.find(i => i.id === "ch-svg").src.slice("data:image/svg+xml;charset=utf-8,".length)
  );
  const sameResetLines = [...sameResetSvg.matchAll(/<line[^>]*data-kind="reset-line"[^>]*x1="([^"]+)"/g)].map(m => Number(m[1]));
  assert.equal(sameResetLines.length, 2);
  assert.ok(Math.abs(sameResetLines[0] - sameResetLines[1]) >= 2);
  // Expired resetAt (<= now) does not render a future reset marker
  state.panel.limitHistory.engines.codex.forEach(p => { p.resetAt = now - halfHour; });
  state.panel.limitHistory.engines.agy.forEach(p => { p.resetAt = 0; });
  const noResetSvg = decodeURIComponent(
    buildMainItems().find(i => i.id === "scroll-node-chart").items.find(i => i.id === "ch-svg").src.slice("data:image/svg+xml;charset=utf-8,".length)
  );
  assert.equal([...noResetSvg.matchAll(/data-kind="reset-line"/g)].length, 0);
});

test("node weekly limit history extracts weekly remaining percent and persists in sqlite", async () => {
  const { createNodeLimitHistory, extractWeeklyRemaining } = await import("./node-limit-history.mjs");
  const { DatabaseSync } = await import("node:sqlite");
  const now = Date.UTC(2026, 11, 16, 12, 0, 0);
  const codexWeekly = extractWeeklyRemaining("codex", {
    ok: true,
    providers: [{
      windows: [
        { label: "5ч", remainingPercent: 40, resetAt: now + 3 * 3600_000 },
        { label: "7д", remainingPercent: 72, resetAt: now + 5 * 86400_000 },
      ],
    }],
  }, now);
  assert.equal(codexWeekly.remainingPercent, 72);

  const agyWeekly = extractWeeklyRemaining("agy", {
    ok: true,
    items: [
      { group: "Gemini", label: "5-hour", remainingPercent: 10, resetAt: now + 2 * 3600_000 },
      { group: "Gemini", label: "1 week", remainingPercent: 84, resetAt: now + 4 * 86400_000 },
      { group: "Claude", label: "Weekly", remainingPercent: 66, resetAt: now + 4 * 86400_000 },
    ],
  }, now);
  assert.equal(agyWeekly.remainingPercent, 66);

  const db = new DatabaseSync(":memory:");
  let fakeNow = now;
  const mockNodes = {
    listOnlineRoutes: () => [{ id: "nd1", engines: ["codex", "agy"] }],
    engineForLimits: (id, eng) => id !== "nd1" ? null : ({
      async getRateLimits() {
        return eng === "codex"
          ? { ok: true, providers: [{ windows: [{ label: "7д", remainingPercent: 77, resetAt: fakeNow + 4 * 86400_000 }] }] }
          : { ok: true, items: [{ group: "Gemini", label: "1 week", remainingPercent: 61, resetAt: fakeNow + 4 * 86400_000 }] };
      },
    }),
  };
  const hist = createNodeLimitHistory({ db, nodes: mockNodes, clock: () => fakeNow });
  hist.recordSample("nd1", "codex", 95, { ts: now - 10 * 86400_000 });
  hist.recordSample("nd1", "agy", 88, { ts: now - 10 * 86400_000 });
  const sampled = await hist.sampleNode("nd1");
  assert.equal(sampled.length, 2);
  const out = hist.getHistory("nd1");
  assert.equal(out.engines.codex.length, 2);
  assert.equal(out.engines.codex.at(-1).pct, 77);
  assert.equal(out.engines.agy.length, 2);
  assert.equal(out.engines.agy.at(-1).pct, 61);
  hist.forgetNode("nd1");
  assert.equal(hist.getHistory("nd1").engines.codex.length, 0);
  db.close();
});

test("CORE and per-node user defaults apply only to newly granted users and persist", { timeout: 15000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "defaults-"));
  const admin = "12345", existing = "23456", nodeOwner = "34567", newcomer = "45678", overrideUser = "56789";
  const internalKey = "d".repeat(48);
  const opts = {
    baseOwner: admin,
    internalKey,
    openclawDir: root,
    dbPath: path.join(root, "core.db"),
    enableTelegramPoller: false,
    openclawConfig: {
      channels: { telegram: { allowFrom: [admin, existing, nodeOwner] } },
      bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: admin } } }],
    },
    adminMetaPath: path.join(root, "meta.json"),
    vmOpts: { userBase: root },
    codexEngine: {},
    agyEngine: {},
  };
  fs.writeFileSync(opts.adminMetaPath, JSON.stringify({
    [existing]: { username: "@existing", codex: false, agy: false },
    [nodeOwner]: { username: "@nodeowner" },
  }));

  let app = createChatApiServer(opts);
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  let url = "http://127.0.0.1:" + app.server.address().port;
  t.after(() => {
    app.shutdown();
    app.server.closeAllConnections();
    app.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const reqApi = async (actor, route, body, status = 200) => {
    const r = await fetch(url + route, {
      method: body ? "POST" : "GET",
      headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": actor, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json();
    assert.equal(r.status, status, route + " " + JSON.stringify(data));
    return data;
  };

  // Enroll a paired node nd2 owned by nodeOwner advertising agy
  const inv = await reqApi(admin, "/admin/api/nodes", { owner: nodeOwner, action: "issue" });
  const nd2Id = inv.nodes[0].id;
  assert.equal(nd2Id, "nd2");
  const pairRes = await fetch(url + "/app/node/v4/pair", {
    method: "POST",
    headers: { "x-amadeus-internal-key": internalKey, "content-type": "application/json" },
    body: JSON.stringify({ token: new URL(inv.invitation).hash.slice(1), key: randomBytes(32).toString("base64url") }),
  });
  assert.equal(pairRes.status, 200);
  const nd2Route = app.db.rawDb.prepare("UPDATE node_enrollments SET engines='agy' WHERE num=2").run();
  assert.ok(nd2Route.changes >= 1);
  // Reload app so nd2 route loads with engines=['agy']
  app.shutdown();
  app.server.close();
  app = createChatApiServer(opts);
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  url = "http://127.0.0.1:" + app.server.address().port;

  // Configure CORE defaults
  await reqApi(nodeOwner, "/admin/api/defaults", { exec: true }, 403);
  await reqApi(admin, "/admin/api/defaults", { quotaMb: 5 }, 400);
  const savedDef = await reqApi(admin, "/admin/api/defaults", {
    exec: true,
    quotaMb: 4096,
    limits: { enabled: true, restrictModels: true, codexMax: 900, agyMax: 750 },
  });
  assert.deepEqual(savedDef.userDefaults, {
    exec: true,
    quotaMb: 4096,
    limits: { enabled: true, restrictModels: true, allowExpensive: false, codexMax: 900, agyMax: 750, claudeMax: 1900 },
  });

  // Configure node default engine grants: nd1 -> codex, nd2 -> agy
  await reqApi(nodeOwner, "/admin/api/node-access", { action: "default-grant", id: "nd1", engine: "codex", enabled: true }, 403);
  await reqApi(admin, "/admin/api/node-access", { action: "default-grant", id: "nd2", engine: "agy", enabled: true }, 403);
  const nd1Def = await reqApi(admin, "/admin/api/node-access", { action: "default-grant", id: "nd1", engine: "codex", enabled: true });
  assert.deepEqual(nd1Def.node.defaultEngines, ["codex"]);
  const nd2Def = await reqApi(nodeOwner, "/admin/api/node-access", { action: "default-grant", id: "nd2", engine: "agy", enabled: true });
  assert.deepEqual(nd2Def.node.defaultEngines, ["agy"]);
  await reqApi(nodeOwner, "/admin/api/node-access", { action: "default-grant", id: "nd2", engine: "codex", enabled: true }, 400);

  // Existing user MUST remain untouched
  const beforeList = await reqApi(admin, "/admin/api/users");
  assert.equal(beforeList.userDefaults.quotaMb, 4096);
  const exBefore = beforeList.users.find(u => u.id === existing);
  assert.equal(exBefore.exec, false);
  assert.equal(exBefore.storage.quotaBytes, 2 * 1024 * 1024 * 1024);
  assert.equal(exBefore.limits.enabled, false);
  assert.equal(exBefore.codex, false);
  assert.equal(app.nodes.access.permits(existing, "nd2", "agy"), false);

  // Grant access to newcomer -> CORE defaults + nd1/nd2 node defaults apply automatically
  const added = await reqApi(admin, "/admin/api/users/upsert", { id: newcomer, username: "@newcomer", allowed: true });
  const nu = added.users.find(u => u.id === newcomer);
  assert.equal(nu.allowed, true);
  assert.equal(nu.exec, true);
  assert.equal(nu.storage.quotaBytes, 4096 * 1024 * 1024);
  assert.equal(nu.limits.enabled, true);
  assert.equal(nu.limits.restrictModels, true);
  assert.equal(nu.limits.codexMax, 900);
  assert.equal(nu.limits.agyMax, 750);
  assert.equal(nu.codex, true);
  assert.equal(nu.agy, false);
  assert.equal(app.nodes.access.permits(newcomer, "nd1", "codex"), true);
  assert.equal(app.nodes.access.permits(newcomer, "nd1", "agy"), false);
  assert.equal(app.nodes.access.permits(newcomer, "nd2", "agy"), true);

  // Explicit override in payload (exec: false) is honored while other defaults still apply
  const overridden = await reqApi(admin, "/admin/api/users/upsert", { id: overrideUser, allowed: true, exec: false });
  const ou = overridden.users.find(u => u.id === overrideUser);
  assert.equal(ou.exec, false);
  assert.equal(ou.storage.quotaBytes, 4096 * 1024 * 1024);
  assert.equal(ou.limits.enabled, true);
  assert.equal(app.nodes.access.permits(overrideUser, "nd1", "codex"), true);
  assert.equal(app.nodes.access.permits(overrideUser, "nd2", "agy"), true);

  // Changing defaults later does NOT mutate existing users or newcomer
  await reqApi(admin, "/admin/api/defaults", { exec: false, quotaMb: 1024, limits: { enabled: false, restrictModels: false } });
  await reqApi(admin, "/admin/api/node-access", { action: "default-grant", id: "nd1", engine: "codex", enabled: false });
  const afterChange = await reqApi(admin, "/admin/api/users");
  const nuAfter = afterChange.users.find(u => u.id === newcomer);
  assert.equal(nuAfter.exec, true);
  assert.equal(nuAfter.storage.quotaBytes, 4096 * 1024 * 1024);
  assert.equal(nuAfter.limits.enabled, true);
  assert.equal(app.nodes.access.permits(newcomer, "nd1", "codex"), true);
});

test("node weekly user attribution computes per-user % share, rising curves, and respects external-usage cap", async () => {
  const { computeNodeUserWeeklyUsage } = await import("./node-limit-history.mjs");
  const day = 24 * 60 * 60 * 1000;
  const hour = 60 * 60 * 1000;
  const now = Date.UTC(2026, 11, 17, 6, 30, 0);
  const resetAt = now + 4 * day;
  const cycleStart = resetAt - 7 * day;

  const { weeklyByUser, userSeries } = computeNodeUserWeeklyUsage({
    now,
    engines: {
      codex: [
        { ts: now - 12 * hour, pct: 50, resetAt },
        { ts: now, pct: 30, resetAt }, // 70% used in current cycle
      ],
      agy: [
        { ts: now - 6 * hour, pct: 40, resetAt: now + 3 * day },
        { ts: now, pct: 40, resetAt: now + 3 * day }, // 60% used
      ],
    },
    ledgerRows: [
      { owner: "1001", engine: "codex", units: 2000, createdAt: cycleStart + day },
      { owner: "1001", engine: "codex", units: 2000, createdAt: now - 2 * hour },
      { owner: "1002", engine: "codex", units: 1000, createdAt: cycleStart + 2 * day },
      // Tiny external-usage edge case on agy: 60% used externally, only 1 unit in ledger -> capped at 0.25%
      { owner: "1002", engine: "agy", units: 1, createdAt: now - hour },
    ],
  });

  // Prefix drop (50%): 2000/3000 = 33.3% (1001) + 16.7% (1002); observed span drop (20%): 100% to 1001 -> 53.3% / 16.7%
  assert.equal(weeklyByUser["1001"].codex, 53.3);
  assert.equal(weeklyByUser["1002"].codex, 16.7);
  // AGY stayed flat (40% -> 40%) during (now - 6h, now], so the 1-unit turn at now - 1h isn't blamed for earlier 60% drop
  assert.ok((weeklyByUser["1002"].agy ?? 0) <= 0.6, `expected cap/zero on tiny ledger units, got ${weeklyByUser["1002"].agy}`);

  const s1 = userSeries.find(s => s.owner === "1001" && s.engine === "codex");
  assert.ok(s1 && s1.segments.length === 1);
  assert.equal(s1.segments[0][0].pct, 0);
  assert.equal(s1.segments[0].at(-1).pct, 53.3);
  // Strictly non-decreasing rising curve
  for (let i = 1; i < s1.segments[0].length; i++) {
    assert.ok(s1.segments[0][i].pct >= s1.segments[0][i - 1].pct);
  }
});

test("admin node tab renders per-user weekly % columns and rising user lines on chart", () => {
  const source = fs.readFileSync(new URL("./public/admin.js", import.meta.url), "utf8");
  const context = {
    textWidth, fitText, wrapWords: (t) => [String(t)], NODE_STATS_USER_COLORS, buildSharedLimitChartPlot, nodeChartEngines, poolDisplayLabel, ROUTING_TAB_ID, createRoutingState, buildRoutingTabItems, ...adminAuthMod, CELL_W: 10, CELL_H: 15, FONT_SIZE: 14, DEFAULT_FONT_SIZE: 14, FONT_SIZES: [14, 15, 16],
    MONO_FONTS: [{}], THEMES: [{ palette: { green: "green", muted: "muted", line: "line", foreground: "fg", background: "bg", dim: "dim", light: "light", amber: "amber" } }],
    FONT_FAMILY_PREF_KEY: "", FONT_SIZE_PREF_KEY: "", THEME_PREF_KEY: "",
    FrameMono: class { mount() { return this; } render() {} setMetricsAndGrid() {} getNode() {} },
    document: { documentElement: { style: { setProperty() {} } }, querySelector() {} },
    location: { pathname: "/admin" },
    window: { innerWidth: 1500, innerHeight: 700, addEventListener() {} },
  };
  const { buildMainItems, state } = vm.runInNewContext(
    source.slice(source.indexOf("function loadAdminPref"), source.lastIndexOf("init();")) + "({ state, buildMainItems })", context);
  const now = Date.UTC(2026, 11, 17, 6, 30, 0);
  const day = 24 * 60 * 60 * 1000;
  const halfHour = 30 * 60 * 1000;
  const resetAt = now + 4 * day;
  const node = { id: "nd1", owner: "1001", mine: true, online: true, engines: ["codex", "agy"], limits: { codex: null, agy: { personal: 1, shared: 3 } } };
  Object.assign(state, {
    cols: 108,
    rows: 32,
    authed: true,
    authChecking: false,
    me: { admin: true, owner: "1001" },
    users: [
      { id: "1001", username: "@alice", allowed: true, admin: true, exec: true, usage: { sessionsCount: 5, messagesCount: 20, totalTokens: 1000, lastActiveAt: now } },
      { id: "1002", username: "@bob", allowed: true, admin: false, exec: false, usage: { sessionsCount: 2, messagesCount: 6, totalTokens: 500, lastActiveAt: now - halfHour } },
    ],
    managed: [node],
    tab: "nd1",
    modal: null,
    panel: {
      node,
      users: [
        { id: "1001", username: "@alice", engines: ["codex", "agy"] },
        { id: "1002", username: "@bob", engines: ["codex"] },
      ],
      limitHistory: {
        nodeId: "nd1",
        bucketMs: halfHour,
        now,
        oldestTs: now - 5 * day,
        engines: {
          codex: [{ ts: now - halfHour, pct: 35, resetAt }, { ts: now, pct: 31, resetAt }],
          agy: [{ ts: now - halfHour, pct: 45, resetAt: now + 3 * day }, { ts: now, pct: 42, resetAt: now + 3 * day }],
          agy_claude: [{ ts: now - halfHour, pct: 60, resetAt: now + 2 * day }, { ts: now, pct: 55, resetAt: now + 2 * day }],
        },
        weeklyByUser: {
          "1001": { codex: 40.2, agy: 57.6, agy_claude: 45 },
          "1002": { codex: 0.6 },
        },
        userSeries: [
          { owner: "1001", engine: "agy", currentPct: 57.6, maxPct: 57.6, segments: [[{ ts: now - 3 * day, pct: 0 }, { ts: now, pct: 57.6 }]] },
          { owner: "1001", engine: "codex", currentPct: 40.2, maxPct: 40.2, segments: [[{ ts: now - 3 * day, pct: 0 }, { ts: now, pct: 40.2 }]] },
          { owner: "1001", engine: "agy_claude", currentPct: 45, maxPct: 45, segments: [[{ ts: now - 3 * day, pct: 0 }, { ts: now, pct: 45 }]] },
        ],
      },
    },
  });

  const items = buildMainItems();
  assert.ok(items.some(i => i.id === "th-pct:codex" && i.text === "cdx %"));
  assert.ok(items.some(i => i.id === "th-pct:agy" && i.text === "agy %"));
  const scroll = items.find(i => i.id === "scroll-users");
  assert.equal(scroll.items.find(i => i.id === "u-pct-codex-1001")?.text, "~40%");
  assert.equal(scroll.items.find(i => i.id === "u-pct-agy-1001")?.text, "~58%");
  assert.equal(scroll.items.find(i => i.id === "u-pct-codex-1002")?.text, "<1%");
  assert.equal(scroll.items.find(i => i.id === "u-pct-agy-1002")?.text, "—");

  const chartScroll = items.find(i => i.id === "scroll-node-chart");
  const svgSrc = chartScroll.items.find(i => i.id === "ch-svg").src;
  const decoded = decodeURIComponent(svgSrc.slice("data:image/svg+xml;charset=utf-8,".length));
  // Inline chart stays clean: ONLY engine remaining-% polylines (codex & agy, no opus/agy_claude), no per-user lines
  assert.equal([...decoded.matchAll(/data-kind="user-line"/g)].length, 0);
  assert.ok(!decoded.includes("agy_claude") && !decoded.includes("opus"));
  const statsBtn = items.find(i => i.id === "btn-node-stats");
  assert.ok(statsBtn && statsBtn.text === "[статистика]");

  // Clicking [статистика] opens detailed modal with rising per-user curves & configurable legend (no opus button/line)
  statsBtn.onActivate();
  assert.equal(state.modal?.kind, "node-stats");
  const modalView = buildMainItems();
  const statsOverlay = modalView.find(i => i.id === "modal-overlay");
  assert.ok(statsOverlay);
  assert.equal(statsOverlay.items.some(i => i.id === "ns-eng-agy_claude"), false);
  const statsChart = statsOverlay.items.find(i => i.id === "scroll-stats-chart");
  const statsSvg = decodeURIComponent(
    statsChart.items.find(i => i.id === "ch-svg").src.slice("data:image/svg+xml;charset=utf-8,".length)
  );
  assert.ok(!statsSvg.includes("agy_claude") && !statsSvg.includes("opus"));
  const userLines = [...statsSvg.matchAll(/<polyline[^>]*data-kind="user-line"[^>]*>/g)];
  const userLabels = [...statsSvg.matchAll(/<text[^>]*data-kind="user-label"[^>]*>([^<]+)<\/text>/g)];
  assert.equal(userLines.length, 2);
  assert.equal(userLabels.length, 2);
  assert.ok(userLabels.some(m => m[1].includes("alice") && m[1].includes("58%")));
  assert.ok(userLabels.some(m => m[1].includes("alice") && m[1].includes("40%")));

  // Toggling agy engine off in modal legend removes agy user line dynamically
  const agyBtn = statsOverlay.items.find(i => i.id === "ns-eng-agy");
  assert.ok(agyBtn);
  agyBtn.onActivate();
  const afterToggle = buildMainItems().find(i => i.id === "modal-overlay");
  const afterSvg = decodeURIComponent(
    afterToggle.items.find(i => i.id === "scroll-stats-chart").items.find(i => i.id === "ch-svg").src.slice("data:image/svg+xml;charset=utf-8,".length)
  );
  assert.equal([...afterSvg.matchAll(/data-kind="user-line"/g)].length, 1);

  // Toggling user off in legend hides their rising lines
  const legendScroll = afterToggle.items.find(i => i.id === "scroll-stats-legend");
  const aliceToggle = legendScroll.items.find(i => i.id === "ns-user-1001");
  assert.ok(aliceToggle);
  aliceToggle.onActivate();
  const afterUserOff = buildMainItems().find(i => i.id === "modal-overlay");
  const afterUserOffSvg = decodeURIComponent(
    afterUserOff.items.find(i => i.id === "scroll-stats-chart").items.find(i => i.id === "ch-svg").src.slice("data:image/svg+xml;charset=utf-8,".length)
  );
  assert.equal([...afterUserOffSvg.matchAll(/data-kind="user-line"/g)].length, 0);

  // CORE tab shows no node weekly % columns and profile modal hides legacy agent row
  state.tab = null;
  state.modal = { kind: "user-detail", user: state.users[0], tab: "profile" };
  const coreItems = buildMainItems();
  assert.ok(!coreItems.some(i => i.id === "th-pct:codex"));
  const overlay = coreItems.find(i => i.id === "modal-overlay");
  assert.ok(!overlay.items.some(i => i.id === "ud-agent" || i.id === "ud-agent-name"));
});

test("Amadeus config migrates once from openclaw.json and serves live v3 stats without OpenClaw", async (t) => {
  const { loadOrMigrateAmadeusConfig } = await import("./server.mjs");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-no-oc-"));
  const legacyPath = path.join(root, "openclaw.json");
  const amadeusCfgPath = path.join(root, "amadeus-config.json");
  const adminMetaPath = path.join(root, "admin-users.json");
  const adminId = "123456";
  const userId = "654321";

  fs.writeFileSync(legacyPath, JSON.stringify({
    channels: { telegram: { allowFrom: [adminId, userId], accounts: { default: { botToken: "999:test-token" } } } },
    bindings: [{ agentId: "admin", comment: "@boss", match: { channel: "telegram", peer: { kind: "direct", id: adminId } } }],
  }));

  const first = loadOrMigrateAmadeusConfig({ configPath: amadeusCfgPath, legacyConfigPath: legacyPath });
  assert.equal(first.migrated, true);
  assert.equal(first.config.telegram.botToken, "999:test-token");
  assert.deepEqual(first.initialAcl.allowed, [adminId, userId]);
  assert.equal(first.initialAcl.rights[adminId].admin, true);

  // Delete legacy openclaw.json completely — subsequent loads must work with zero dependency on it
  fs.unlinkSync(legacyPath);
  const second = loadOrMigrateAmadeusConfig({ configPath: amadeusCfgPath, legacyConfigPath: legacyPath });
  assert.equal(second.migrated, false);
  assert.equal(second.config.telegram.botToken, "999:test-token");

  const internalKey = "n".repeat(48);
  const app = createChatApiServer({
    internalKey,
    amadeusConfig: first.config,
    initialAcl: first.initialAcl,
    dbPath: path.join(root, "amadeus.db"),
    adminMetaPath,
    enableTelegramPoller: false,
    vmOpts: { userBase: root },
    codexEngine: {},
    agyEngine: {},
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const port = app.server.address().port;
  t.after(() => {
    app.shutdown();
    app.server.closeAllConnections();
    app.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Seed live v3 session + message in amadeus.db
  const created = app.db.createSession(userId, {
    engine: "codex",
    title: "live chat",
  });
  app.db.patchSession(created.key, userId, { addInputTokens: 1200, addOutputTokens: 300 });
  app.db.appendMessage({
    entryId: "m1",
    sessionKey: created.key,
    owner: userId,
    role: "user",
    text: "hello",
    createdAt: 1700000010000,
  });

  const res = await fetch(`http://127.0.0.1:${port}/admin/api/users`, {
    headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": adminId },
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  const uRow = data.users.find(u => u.id === userId);
  assert.equal(uRow.usage.sessionsCount, 1);
  assert.equal(uRow.usage.messagesCount, 1);
  assert.equal(uRow.usage.totalTokens, 1500);
  assert.ok(uRow.usage.lastActiveAt > 0);
  assert.equal(data.summary.totalSessions, 1);
  assert.equal(data.summary.totalTokens, 1500);
  assert.equal(fs.existsSync(legacyPath), false);
});

test("interval drop-span attribution, separate AGY Opus pool migration, image/subagent weights, and personal limits API", async (t) => {
  const { computeNodeUserWeeklyUsage, createNodeLimitHistory, extractWeeklyPools } = await import("./node-limit-history.mjs");
  const { countSpecialToolCalls, computeFinalTurnUnits } = await import("./user-limits.mjs");
  const { DatabaseSync } = await import("node:sqlite");

  // 1. Special weights for image-generator & subagents
  const baseUnits = computeFinalTurnUnits({ engine: "agy", model: "agy/gemini-4-neon", thinkingLevel: "medium", toolCalls: 1, outputChars: 400 });
  const spec = countSpecialToolCalls(["invoke_subagent", "image-generator"], 1);
  assert.equal(spec.imageCalls, 1);
  assert.equal(spec.subagentCalls, 1);
  const heavyUnits = computeFinalTurnUnits({
    engine: "agy", model: "agy/gemini-4-neon", thinkingLevel: "medium",
    toolCalls: 2, outputChars: 400, imageCalls: spec.imageCalls, subagentCalls: spec.subagentCalls,
  });
  assert.ok(heavyUnits > baseUnits * 2.5, `expected image+subagent boost, got ${heavyUnits} vs ${baseUnits}`);

  // 2. Separate AGY Gemini + Claude/Opus weekly pools + old table CHECK migration
  const now = Date.UTC(2026, 11, 17, 12, 0, 0);
  const day = 24 * 60 * 60 * 1000;
  const halfHour = 30 * 60 * 1000;
  const pools = extractWeeklyPools("agy", {
    ok: true,
    items: [
      { group: "Gemini Models", label: "Weekly Limit Remaining", remainingPercent: 40, resetAt: now + 3 * day },
      { group: "Gemini Models", label: "Five Hour Limit Remaining", remainingPercent: 90, resetAt: now + 3 * 3600_000 },
      { group: "Claude and GPT models", label: "Weekly Limit Remaining", remainingPercent: 50, resetAt: now + 2 * day },
    ],
  }, now);
  assert.equal(pools.length, 2);
  assert.equal(pools.find(p => p.pool === "agy").remainingPercent, 40);
  assert.equal(pools.find(p => p.pool === "agy_claude").remainingPercent, 50);

  const memDb = new DatabaseSync(":memory:");
  // Simulate legacy schema before agy_claude was allowed
  memDb.exec(`
    CREATE TABLE node_limit_history (
      node_id TEXT NOT NULL,
      engine TEXT NOT NULL CHECK (engine IN ('codex', 'agy')),
      bucket_ts INTEGER NOT NULL,
      remaining_percent REAL NOT NULL,
      reset_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (node_id, engine, bucket_ts)
    ) STRICT;
    INSERT INTO node_limit_history VALUES ('nd1', 'codex', ${now - halfHour}, 80, ${now + 4 * day});
  `);
  const hist = createNodeLimitHistory({ db: memDb, clock: () => now });
  hist.record("nd1", "agy", {
    ok: true,
    items: [
      { group: "Gemini Models", label: "Weekly Limit Remaining", remainingPercent: 40, resetAt: now + 3 * day },
      { group: "Claude and GPT models", label: "Weekly Limit Remaining", remainingPercent: 50, resetAt: now + 2 * day },
    ],
  }, now);
  const out = hist.getHistory("nd1");
  assert.equal(out.engines.codex.length, 1);
  assert.equal(out.engines.agy.at(-1).pct, 40);
  assert.equal(out.engines.agy_claude.at(-1).pct, 50);
  memDb.close();

  // 3. Interval drop-span attribution: flat buckets merge, external drops ignored, Opus pool isolated
  const resetAt = now + 4 * day;
  const cycleStart = resetAt - 7 * day;
  const t0 = now - 4 * halfHour;
  const t1 = now - 3 * halfHour;
  const t2 = now - 2 * halfHour;
  const t3 = now - 1 * halfHour;
  const attr = computeNodeUserWeeklyUsage({
    now,
    bucketMs: halfHour,
    engines: {
      codex: [
        { ts: t0, pct: 80, resetAt }, // prefix drop: 20% -> Alice only
        { ts: t1, pct: 80, resetAt }, // flat bucket while Bob starts working
        { ts: t2, pct: 74, resetAt }, // -6% drop over (t0, t2] -> Bob only!
        { ts: t3, pct: 70, resetAt }, // -4% external CLI drop over (t2, t3] -> nobody!
      ],
      agy: [
        { ts: t0, pct: 60, resetAt: now + 3 * day },
        { ts: now, pct: 60, resetAt: now + 3 * day },
      ],
      agy_claude: [
        { ts: t0, pct: 75, resetAt: now + 2 * day },
        { ts: now, pct: 75, resetAt: now + 2 * day },
      ],
    },
    ledgerRows: [
      { owner: "1001", engine: "codex", model: "openai/gpt-6.3-astra", units: 200, createdAt: cycleStart + day },
      { owner: "1002", engine: "codex", model: "openai/gpt-6.3-astra", units: 40, createdAt: t0 + 10 * 60_000 },
      { owner: "1001", engine: "agy", model: "agy/gemini-4-neon", units: 100, createdAt: cycleStart + day },
      { owner: "1002", engine: "agy", model: "agy/claude-opus-5-5", units: 80, createdAt: cycleStart + day },
    ],
  });
  assert.equal(attr.weeklyByUser["1001"].codex, 20);
  assert.equal(attr.weeklyByUser["1002"].codex, 6);
  assert.equal(attr.weeklyByUser["1001"].agy, 40);
  assert.equal(attr.weeklyByUser["1002"].agy_claude, 25);
  assert.equal(attr.weeklyByUser["1001"].agy_claude, undefined);

  // 4. End-to-end GET /app/api/limits?source=personal returns personal.rolling & personal.weeklyShare (owner-isolated)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-personal-lim-"));
  const internalKey = "p".repeat(48);
  const alice = "111222";
  const bob = "333444";
  const app = createChatApiServer({
    baseOwner: alice,
    internalKey,
    openclawConfig: {
      channels: { telegram: { allowFrom: [alice, bob] } },
      bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: alice } } }],
    },
    dbPath: path.join(root, "amadeus.db"),
    adminMetaPath: path.join(root, "admin-users.json"),
    enableTelegramPoller: false,
    clock: () => now,
    vmOpts: { userBase: root },
    codexEngine: { getRateLimits: async () => ({ ok: true, providers: [{ windows: [{ label: "7д", remainingPercent: 70, resetAt }] }] }) },
    agyEngine: { getRateLimits: async () => ({ ok: true, items: [{ group: "Claude and GPT models", label: "Weekly Limit Remaining", remainingPercent: 50, resetAt: now + 2 * day }] }) },
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const port = app.server.address().port;
  t.after(() => {
    app.shutdown();
    app.server.closeAllConnections();
    app.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Seed limit samples & ledger turns for both alice and bob
  app.nodeLimitHistory.recordSample("nd1", "codex", 70, { resetAt, ts: now });
  app.nodeLimitHistory.recordSample("nd1", "agy_claude", 50, { resetAt: now + 2 * day, ts: now });
  app.db.insertUsageLedger({
    owner: alice, sessionKey: "s1", nodeId: "nd1", runId: "r1", engine: "codex",
    model: "openai/gpt-6.3-astra", units: 200, inputTokens: 1000, outputTokens: 200, toolCalls: 3, createdAt: now - 3600_000,
  });
  app.db.insertUsageLedger({
    owner: bob, sessionKey: "s2", nodeId: "nd1", runId: "r2", engine: "codex",
    model: "openai/gpt-6.3-astra", units: 100, inputTokens: 500, outputTokens: 100, toolCalls: 1, createdAt: now - 3600_000,
  });
  app.db.insertUsageLedger({
    owner: alice, sessionKey: "s3", nodeId: "nd1", runId: "r3", engine: "agy",
    model: "agy/claude-opus-5-5", units: 100, inputTokens: 100, outputTokens: 50, toolCalls: 2, createdAt: now - 1800_000,
  });

  const limRes = await fetch(`http://127.0.0.1:${port}/app/api/limits?source=personal`, {
    headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": alice },
  });
  assert.equal(limRes.status, 200);
  const limData = await limRes.json();
  assert.equal(limData.personal.rolling.window5h.turnsCount, 2);
  assert.equal(limData.personal.rolling.window5h.codexUnits, 200);
  assert.equal(limData.personal.rolling.window5h.agyClaudeUnits, 100);
  assert.equal(limData.personal.rolling.window7d.units, 300);
  // Alice has 200/(200+100) of 30% codex = 20% of full weekly quota (66.7% share of consumed)
  assert.equal(limData.personal.weeklyShare.pools.codex.userUsedPercent, 20);
  assert.equal(limData.personal.weeklyShare.pools.codex.shareOfUsedPercent, 66.7);
  assert.equal(limData.personal.weeklyShare.pools.agy_claude.userUsedPercent, 50);
  // Zero leakage of bob's owner ID
  assert.ok(!JSON.stringify(limData).includes(bob));

  // 5. GET /app/api/limits?source=history returns anonymized client chart history (no opus, no other owner IDs)
  const histRes = await fetch(`http://127.0.0.1:${port}/app/api/limits?source=history&nodeId=nd1`, {
    headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": alice },
  });
  assert.equal(histRes.status, 200);
  const histData = await histRes.json();
  assert.equal(histData.nodeId, "nd1");
  assert.equal(histData.source, "history");
  assert.ok(Array.isArray(histData.history?.engines?.codex) && histData.history.engines.codex.length >= 1);
  assert.equal(histData.history?.engines?.agy_claude, undefined);
  assert.ok(histData.history.userSeries.some(s => s.self === true && s.seriesId === "self" && s.engine === "codex"));
  assert.ok(histData.history.userSeries.some(s => s.self === false && s.seriesId === "u1" && s.engine === "codex"));
  assert.equal(histData.history.userSeries.some(s => s.engine === "agy_claude"), false);
  assert.equal(histData.history.userSeries.some(s => "owner" in s), false);
  assert.ok(!JSON.stringify(histData).includes(bob));
});

test("admin node modals: owner picker counts, header refresh, revoke/issue token labels", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "node-counts-"));
  const admin = "10001", owner = "10002", guest = "10003";
  const internalKey = "c".repeat(48);
  const app = createChatApiServer({
    baseOwner: admin,
    internalKey,
    dbPath: path.join(root, "core.db"),
    adminMetaPath: path.join(root, "meta.json"),
    enableTelegramPoller: false,
    openclawConfig: {
      channels: { telegram: { allowFrom: [admin, owner, guest] } },
      bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: admin } } }],
    },
    vmOpts: { userBase: root },
    codexEngine: {},
    agyEngine: {},
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const baseUrl = "http://127.0.0.1:" + app.server.address().port;
  t.after(() => {
    app.shutdown();
    app.server.closeAllConnections();
    app.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const apiReq = async (route, body) => {
    const r = await fetch(baseUrl + route, {
      method: body ? "POST" : "GET",
      headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": admin, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    assert.equal(r.status, 200);
    return r.json();
  };

  // Issue 2 nodes for owner (1 paired, 1 pending), plus 1 expired that must not count
  const inv1 = await apiReq("/admin/api/nodes", { owner, action: "issue" });
  const inv2 = await apiReq("/admin/api/nodes", { owner, action: "issue" });
  const invExpired = await apiReq("/admin/api/nodes", { owner, action: "issue" });
  app.db.rawDb.exec("UPDATE node_enrollments SET expires=0 WHERE num=4");
  const pairRes = await fetch(baseUrl + "/app/node/v4/pair", {
    method: "POST",
    headers: { "x-amadeus-internal-key": internalKey, "content-type": "application/json" },
    body: JSON.stringify({ token: new URL(inv1.invitation).hash.slice(1), key: randomBytes(32).toString("base64url") }),
  });
  assert.equal(pairRes.status, 200);
  assert.ok(inv2.invitation && invExpired.invitation);

  const usersResp = await apiReq("/admin/api/users");
  const byId = Object.fromEntries(usersResp.users.map(u => [u.id, u]));
  assert.equal(byId[admin].nodesCount, 1);
  assert.equal(byId[owner].nodesCount, 2);
  assert.equal(byId[guest].nodesCount, 0);

  // Verify admin UI rendering for node-owners and nodes modals
  const source = fs.readFileSync(new URL("./public/admin.js", import.meta.url), "utf8");
  const context = {
    textWidth, fitText, wrapWords: (v) => [String(v)], ROUTING_TAB_ID, createRoutingState, buildRoutingTabItems, ...adminAuthMod, CELL_W: 10, CELL_H: 15, FONT_SIZE: 14, DEFAULT_FONT_SIZE: 14, FONT_SIZES: [14, 15, 16],
    MONO_FONTS: [{}], THEMES: [{ palette: { green: "green", muted: "muted", line: "line", foreground: "fg", background: "bg", dim: "dim", light: "light", amber: "amber" } }],
    FONT_FAMILY_PREF_KEY: "", FONT_SIZE_PREF_KEY: "", THEME_PREF_KEY: "",
    FrameMono: class { mount() { return this; } render() {} setMetricsAndGrid() {} getNode() {} },
    document: { documentElement: { style: { setProperty() {} } }, querySelector() {} },
    location: { pathname: "/admin" },
    window: { innerWidth: 1500, innerHeight: 700, addEventListener() {} },
  };
  const { state, buildMainItems } = vm.runInNewContext(
    source.slice(source.indexOf("function loadAdminPref"), source.lastIndexOf("init();")) + "({ state, buildMainItems })",
    context
  );
  Object.assign(state, {
    cols: 108,
    rows: 32,
    authed: true,
    authChecking: false,
    me: { admin: true, owner: admin, baseOwner: admin },
    users: [
      { id: admin, username: "@boss", allowed: true, nodesCount: 1 },
      { id: owner, username: "@UtritDark", allowed: true, nodesCount: 2 },
      { id: guest, username: "@guest", allowed: true, nodesCount: 0 },
    ],
    managed: [],
    tab: null,
    modal: { kind: "node-owners" },
  });

  const ownersOverlay = buildMainItems().find(i => i.id === "modal-overlay");
  assert.equal(ownersOverlay.items.find(i => i.id === "no-box").title, "выбор владельца");
  assert.ok(!JSON.stringify(ownersOverlay).includes("выбери аккаунт"));
  const ownersScroll = ownersOverlay.items.find(i => i.id === "no-users");
  assert.equal(ownersScroll.y, 2);
  assert.equal(ownersScroll.items.find(i => i.id === "no-cnt-" + admin)?.text, "1 нода");
  assert.equal(ownersScroll.items.find(i => i.id === "no-cnt-" + owner)?.text, "2 ноды");
  assert.equal(ownersScroll.items.find(i => i.id === "no-cnt-" + guest)?.text, "0 нод");
  for (const id of [admin, owner, guest]) {
    const btn = ownersScroll.items.find(i => i.id === "no-user-" + id);
    const cnt = ownersScroll.items.find(i => i.id === "no-cnt-" + id);
    assert.ok(btn.x + textWidth(btn.text) < cnt.x, `overlap for ${id}`);
  }

  // Node modal: [обновить] in top border left of [×], [отозвать токен], [выдать новый токен]
  state.modal = {
    kind: "nodes",
    user: { id: owner, username: "@UtritDark" },
    parent: { kind: "node-owners" },
    nodes: [{ id: "nd2", name: "utr", online: true, paired: true }],
  };
  const nodeOverlay = buildMainItems().find(i => i.id === "modal-overlay");
  const refBtn = nodeOverlay.items.find(i => i.id === "nd-refresh");
  const hdrDot = nodeOverlay.items.find(i => i.id === "nd-hdr-dot");
  const closeBtn = nodeOverlay.items.find(i => i.id === "nd-close");
  assert.equal(refBtn.y, 0);
  assert.equal(refBtn.text, "[обновить]");
  assert.equal(refBtn.x + textWidth(refBtn.text), hdrDot.x);
  assert.equal(hdrDot.x + textWidth(hdrDot.text), closeBtn.x);
  const dropBtn = nodeOverlay.items.find(i => i.id === "nd-drop-nd2");
  assert.equal(dropBtn.text, "[отозвать токен]");
  assert.ok(dropBtn.x + textWidth(dropBtn.text) <= nodeOverlay.width - 3);
  const rowLbl = nodeOverlay.items.find(i => i.id === "nd-nd2");
  assert.ok(rowLbl.x + rowLbl.width < dropBtn.x);
  assert.equal(nodeOverlay.items.find(i => i.id === "nd-add").text, "[выдать новый токен]");

  // Clicking revoke once switches to [точно?]
  dropBtn.onActivate();
  const confirmOverlay = buildMainItems().find(i => i.id === "modal-overlay");
  assert.equal(confirmOverlay.items.find(i => i.id === "nd-drop-nd2").text, "[точно?]");
});

test("admin settings button opens FrameMono hub-settings modal without native HTML dialog", async () => {
  const source = fs.readFileSync(new URL("./public/admin.js", import.meta.url), "utf8");
  assert.ok(!source.includes("createElement('dialog')") && !source.includes('createElement("dialog")'));
  assert.ok(!source.includes("window.alert("));

  const savedCalls = [];
  let coreSupported = true;
  const mockFetch = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    if (url.endsWith("/admin/api/core/settings") && (!init.method || init.method === "GET")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          supported: coreSupported,
          domains: ["core.example.org", "alt.example.org"],
          lanEnabled: true,
          lanAddress: "http://192.168.1.50:24881",
          lanNodes: false,
          listenPort: 24881,
          detectedLanIps: ["192.168.1.50"],
          poll: true,
          botConfigured: true,
          botMasked: "12345…abc",
          hub: {
            ready: true,
            url: "https://hub.example.org",
            autoUpdate: "beta",
            updateMode: "normal",
            sequence: Date.UTC(2026, 11, 20, 12, 0, 0),
            coreUpdate: {
              supported: true,
              channel: "beta",
              updateMode: "normal",
              currentVersion: 9,
              webVersion: 534,
              nodeVersion: 100,
              availableVersion: 10,
            },
          },
          safeRestart: { state: "idle" },
        }),
      };
    }
    if (url.endsWith("/admin/api/hub") && init.method === "POST") {
      savedCalls.push({ url, body });
      return { ok: true, status: 200, json: async () => ({ ready: true, ...body }) };
    }
    if (url.endsWith("/admin/api/core/settings") && init.method === "POST") {
      savedCalls.push({ url, body });
      return { ok: true, status: 200, json: async () => ({ ok: true, supported: true, ...body, restarting: false }) };
    }
    if (url.endsWith("/admin/api/core/logs")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, text: "line one\nline two" }) };
    }
    throw new Error("unexpected fetch: " + url);
  };

  let createdDialog = false;
  const context = {
    textWidth,
    fitText,
    wrapWords,
    ROUTING_TAB_ID,
    createRoutingState,
    buildRoutingTabItems,
    ...adminAuthMod,
    CELL_W: 10,
    CELL_H: 15,
    FONT_SIZE: 14,
    DEFAULT_FONT_SIZE: 14,
    FONT_SIZES: [14, 15, 16],
    MONO_FONTS: [{}],
    THEMES: [{ palette: { green: "green", muted: "muted", line: "line", foreground: "fg", background: "bg", dim: "dim", light: "light", amber: "amber" } }],
    FONT_FAMILY_PREF_KEY: "",
    FONT_SIZE_PREF_KEY: "",
    THEME_PREF_KEY: "",
    FrameMono: class { mount() { return this; } render() {} setMetricsAndGrid() {} getNode() {} },
    document: {
      documentElement: { style: { setProperty() {} } },
      querySelector() {},
      createElement(tag) {
        if (tag === "dialog") createdDialog = true;
        return { style: {}, addEventListener() {}, append() {} };
      },
    },
    location: { pathname: "/admin", protocol: "https:", hostname: "core.example.org", origin: "https://core.example.org" },
    window: { innerWidth: 1200, innerHeight: 700, addEventListener() {} },
    fetch: mockFetch,
    setTimeout,
    clearTimeout,
  };
  const { buildMainItems, state, openHub } = vm.runInNewContext(
    source.slice(source.indexOf("function loadAdminPref"), source.lastIndexOf("init();")) + "({ state, buildMainItems, openHub })",
    context
  );
  Object.assign(state, {
    cols: 96,
    rows: 34,
    authed: true,
    authChecking: false,
    me: { admin: true, owner: "1001", username: "@boss" },
    users: [],
    managed: [],
    tab: null,
    modal: null,
  });

  // Footer button [настройки] invokes FrameMono overlay instead of HTML <dialog>
  const mainItems = buildMainItems();
  const cfgBtn = mainItems.find(i => i.id === "ft-hub");
  assert.ok(cfgBtn && cfgBtn.text === "[настройки]");
  const pending = openHub();
  assert.equal(state.modal?.kind, "hub-settings");
  assert.equal(state.modal?.loading, true);
  assert.ok(buildMainItems().find(i => i.id === "modal-overlay"));
  await pending;

  assert.equal(createdDialog, false);
  assert.equal(state.modal?.loading, false);
  assert.equal(state.modal?.tab, "access");

  const assertOverlayBounds = (overlay) => {
    assert.ok(overlay && overlay.type === "overlay");
    assert.ok(overlay.x >= 0 && overlay.y >= 0);
    assert.ok(overlay.x + overlay.width <= state.cols);
    assert.ok(overlay.y + overlay.height <= state.rows);
    const scroll = overlay.items.find(i => i.type === "scroll");
    assert.ok(scroll);
    for (const item of scroll.items) {
      assert.ok(item.x >= 0, `negative x on ${item.id}`);
      const w = item.width ?? (item.text ? textWidth(item.text) : 0);
      assert.ok(item.x + w <= scroll.width - 1, `overflow on ${item.id}: ${item.x}+${w} > ${scroll.width - 1}`);
      if (item.type === "button") {
        assert.ok(item.text.startsWith("[") && item.text.endsWith("]"), `button syntax on ${item.id}: ${item.text}`);
        assert.ok(["green", "muted", undefined].includes(item.color), `button color on ${item.id}: ${item.color}`);
      }
    }
  };

  // Test all 3 tabs on wide and narrow viewports (both idle and active safe-restart states)
  for (const rsState of [
    { state: "idle" },
    { state: "waiting", mode: "normal", totalActive: 2, pendingQueuedCount: 1, reason: "core-auto-update-v9" },
    { state: "draining", mode: "fast", totalActive: 1, pendingQueuedCount: 3, reason: "admin-restart" },
  ]) {
    state.modal.cfg.safeRestart = rsState;
    state.modal.settings.safeRestart = rsState;
    for (const [cols, rows] of [[96, 34], [34, 22]]) {
      state.cols = cols;
      state.rows = rows;
      for (const tab of ["access", "hub", "service"]) {
        state.modal.tab = tab;
        const ov = buildMainItems().find(i => i.id === "modal-overlay");
        assertOverlayBounds(ov);
      }
    }
  }
  state.modal.cfg.safeRestart = { state: "idle" };
  state.modal.settings.safeRestart = { state: "idle" };

  // Test domain add, logs load, and save
  state.cols = 96;
  state.rows = 34;
  state.modal.tab = "access";
  state.modal.newDomain = "third.example.org";
  const accOv = buildMainItems().find(i => i.id === "modal-overlay");
  const accScroll = accOv.items.find(i => i.id === "hs-scroll-access");
  accScroll.items.find(i => i.id === "hs-add-domain").onActivate();
  assert.deepEqual(Array.from(state.modal.domains), ["core.example.org", "alt.example.org", "third.example.org"]);

  state.modal.tab = "service";
  const srvOv = buildMainItems().find(i => i.id === "modal-overlay");
  await srvOv.items.find(i => i.id === "hs-scroll-service").items.find(i => i.id === "hs-core-logs").onActivate();
  assert.equal(state.modal.logsText, "line one\nline two");
  assertOverlayBounds(buildMainItems().find(i => i.id === "modal-overlay"));

  await buildMainItems().find(i => i.id === "modal-overlay").items.find(i => i.id === "hs-save").onActivate();
  assert.equal(savedCalls.length, 2);
  assert.equal(state.modal, null);

  // Non-core server hides access tab and defaults to hub
  coreSupported = false;
  await openHub();
  assert.equal(state.modal?.tab, "hub");
  const nonCoreOv = buildMainItems().find(i => i.id === "modal-overlay");
  assert.ok(!nonCoreOv.items.some(i => i.id === "hs-tab-access"));
  assertOverlayBounds(nonCoreOv);
});




