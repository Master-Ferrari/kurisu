import assert from "node:assert/strict";
import { test } from "node:test";
import tls from "node:tls";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { X509Certificate } from "node:crypto";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { createChatApiServer } from "./server.mjs";
import { coreFiles } from "./core-files.mjs";
import { credentials } from "./node-wire.mjs";
import { serveNode } from "../amadeus-node/worker.mjs";


test("personal Core folder denies escapes, stale revisions and read-only changes", async t => {
  const ownerRoot = fs.mkdtempSync(path.join(os.tmpdir(), "core-"));
  t.after(() => fs.rmSync(ownerRoot, { recursive: true, force: true }));
  const vmRoot = path.join(ownerRoot, "project");
  fs.mkdirSync(vmRoot);
  fs.symlinkSync(ownerRoot, path.join(vmRoot, "parent"));
  const scope = { ownerRoot, vmRoot };
  const write = { operation: "write", file: "note", text: "hello" };
  const { revision } = await coreFiles(scope, write);
  assert.equal((await coreFiles(scope, { operation: "read", file: "note" })).text, "hello");
  await assert.rejects(coreFiles(scope, { ...write, file: "parent/other" }));
  await assert.rejects(coreFiles(scope, { ...write, file: "../other" }));
  await assert.rejects(coreFiles(scope, write));
  await assert.rejects(coreFiles({ ...scope, readOnly: true }, { ...write, revision }));
  await coreFiles(scope, { ...write, text: "new", revision });
  await assert.rejects(coreFiles(scope, { ...write, revision }), /changed/);
});

test("node menu precedes engine, narrows models and blocks offline creation", async t => {
  const { registerHooks } = await import("node:module");
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/") ? new URL("./public/" + spec.slice(5), import.meta.url).href : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());
  const { buildModalOverlay } = await import("./public/modules/modals.js");


  for (const cols of [34, 100]) {
    const state = { cols, rows: 50, models: [], me: { agyEnabled: true },
      modal: { kind: "new-project", nodeId: "nd1", engine: "openclaw" },
      nodes: [{ id: "nd1", online: true, engines: ["codex", "agy"] },
        { id: "nd2", online: true, engines: ["agy"] }],
      nodeModels: { nd2: [{ id: "agy/remote" }] } };
    let created;
    const item = id => buildModalOverlay({ state, draw() {}, createProject(...args) { created = args; } })
      .items.find(i => i.id === id);
    const both = state.nodes;
    for (const only of [[], [both[0]], [both[1]]]) {
      state.nodes = only;
      assert.equal(item("np-node"), undefined);
      assert.equal(item("np-engine").x, 3);
    }
    await item("np-ok").onActivate();
    assert.equal(created[3].nodeId, "nd2");
    state.nodes = both;
    state.modal = { kind: "new-project", nodeId: "nd1", engine: "openclaw" };
    assert.match(item("np-node").text, /nd1/);
    state.nodes[1].name = "лёд";
    assert.match(item("np-node").options[1].text, /лёд/);
    item("np-node").options[1].onActivate();
    assert.match(item("np-node").text, /лёд/);
    assert.equal(item("np-engine").options.length, 1);
    assert.match(item("np-model").text, /remote/);
    assert.ok(item("np-node").y < item("np-engine").y ||
      item("np-node").x + item("np-node").width <= item("np-engine").x);
    state.nodes[1].online = false;
    assert.equal(item("np-ok").disabled, true);
    state.nodes[1].online = true;
    await item("np-ok").onActivate();
    assert.equal(created[1], "agy");
    assert.equal(created[3].nodeId, "nd2");
  }

  // The routing row shares the same columns and rhythm as all other controls.
  for (const cols of [30, 34, 59, 60, 70, 100]) {
    for (const rows of [22, 48]) {
      for (const count of [1, 2]) {
        const state = { cols, rows, models: [], me: {}, nodes: [
          { id: "nd1", online: true, engines: ["codex", "agy"] },
          { id: "nd2", name: "sky", online: true, engines: ["agy"] },
        ].slice(0, count), modal: { kind: "new-project", nodeId: "nd1" } };
        const snapshot = () => {
          const { items, width, height } = buildModalOverlay({ state, draw() {} });
          assert.ok(height < rows);
          const box = items.find(i => i.id === "np-box");
          assert.equal(box.dividers.length, 2);
          const [nameDividerY, modelDividerY] = box.dividers;
          assert.ok(items.find(i => i.id === "np-input").y < nameDividerY);
          const controls = items.filter(i => i.type === "menu" || ["np-ws", "np-mcp", "np-tg", "np-intro"].includes(i.id));
          const find = id => controls.find(i => i.id === id);
          assert.equal(!!find("np-node"), count === 2);
          if (count === 2) assert.equal(find("np-node").text, "[нода:nd1]");
          assert.match(find("np-engine").text, /^\[движок:(cdx|agy)\]$/);
          assert.match(find("np-model").text, /^\[модель:/);
          if (cols >= 60) assert.equal(find("np-intro").text, "[читать вступительное слово проекта: вкл]");
          assert.equal(find("np-intro").label, "читать вступительное слово проекта: вкл");
          for (const id of [...(count === 2 ? ["np-node"] : []), "np-engine", "np-model", "np-think"]) {
            assert.ok(find(id).y > nameDividerY && find(id).y < modelDividerY, id);
          }
          for (const id of ["np-proj", "np-ws", "np-mcp", "np-tg", "np-perm", "np-intro"]) {
            assert.ok(find(id).y > modelDividerY && find(id).y < height - 1, id);
          }
          const ys = [...new Set(controls.map(i => i.y))].sort((a, b) => a - b);
          const slots = [...ys, modelDividerY].sort((a, b) => a - b);
          const step = slots[1] - slots[0];
          assert.equal(step, 1);
          assert.equal(items.find(i => i.id === "np-lbl").y, 1);
          assert.equal(items.find(i => i.id === "np-input").y, 2);
          assert.equal(nameDividerY, 3);
          assert.equal(slots[0], nameDividerY + step);
          const xs = [...new Set(controls.map(i => i.x))];
          assert.equal(xs.length, cols >= 60 ? 2 : 1);
          assert.equal(find("np-engine").x, count === 2 ? find("np-think").x : 3);
          assert.equal(find("np-perm").x, find("np-think").x);
          assert.equal(find("np-mcp").x, find("np-think").x);
          for (const [index, y] of slots.entries()) {
            assert.equal(y, slots[0] + index * step);
            let end = 1;
            for (const item of controls.filter(i => i.y === y).sort((a, b) => a.x - b.x)) {
              assert.ok(item.x > end, item.id);
              end = item.x + item.text.length;
              assert.ok(end <= width - 3, item.id);
            }
          }
          return controls.map(i => [i.id, i.x, i.y]);
        };
        const baseline = snapshot();
        Object.assign(state.modal, {
          engine: "agy", model: "agy/long-model-name-for-alignment", autoApprove: true, mirrorTelegram: false,
          workspace: { mode: "pc", name: "long-project-name", deviceLabel: "long-device-name" },
        });
        assert.deepEqual(snapshot(), baseline);
      }
    }
  }

  for (const cols of [24, 34, 46, 100]) {
    const state = { cols, rows: 40, me: { agyEnabled: true }, modal: { kind: "limits", nodeId: "nd1" },
      nodes: [{ id: "nd1", online: true, engines: ["agy"] }], limits: { sources: {}, data: {} } };
    const loads = [];
    const item = id => buildModalOverlay({ state, draw() {}, loadLimits(force) { loads.push([state.modal.nodeId, force]); } })
      .items.find(i => i.id === id);
    const singlePicker = item("lm-node");
    assert.ok(singlePicker && singlePicker.options.length === 2);
    assert.match(singlePicker.options[1].text, /groq/);
    state.me.limitsRestricted = true;
    assert.equal(item("lm-node"), undefined);
    state.me.limitsRestricted = false;
    state.nodes.push({ id: "nd2", name: "sun", online: false, engines: ["agy"] });
    const picker = item("lm-node");
    assert.equal(picker.y, 0);
    assert.ok(picker.x > 0 && picker.x + picker.width < item("lm-ref").x);
    assert.match(picker.options[1].text, /недоступна/);
    picker.options[1].onActivate();
    assert.match(item("lm-node").text, /sun/);
    item("lm-ref").onActivate();
    assert.deepEqual(loads, [["nd2", undefined], ["nd2", true]]);
  }
});

test("limits ignore stale replies and keep Core usage separate from node subscriptions", async () => {
  const { loadNodeLimits } = await import("./public/modules/limits.js");
  const nodes = [{ id: "nd1", online: true, engines: ["codex"] },
    { id: "nd2", online: true, engines: ["agy"] }];
  const state = { me: {}, modal: { kind: "limits", nodeId: "nd1", nodes }, limits: {} };
  const calls = [];
  const delayed = Promise.withResolvers();
  const api = async path => {
    if (path === "/app/api/nodes") return { nodes };
    const { source, nodeId, refresh } = Object.fromEntries(new URL(path, "http://localhost").searchParams);
    calls.push([source, nodeId, refresh]);
    if (source === "codex") return delayed.promise;
    return { nodeId, [source]: { ok: true } };
  };
  const ctx = { state, api, draw() {} };
  const first = loadNodeLimits(ctx);
  state.modal.nodeId = "nd2";
  await loadNodeLimits(ctx, true);
  delayed.resolve({ nodeId: "nd1", codex: { ok: true } });
  await first;
  assert.deepEqual(calls.filter(c => c[1]), [["codex", "nd1", undefined], ["agy", "nd2", "1"]]);
  assert.equal(state.limits.data.codex.enabled, false);
  assert.equal(state.limits.data.agy.ok, true);
  assert.equal(state.limits.data.personal.ok, true);
  await loadNodeLimits({ ...ctx, api: async () => ({ agy: { ok: true } }) });
  assert.equal(state.limits.data.agy.ok, false, "never display an unconfirmed remote result");
  nodes[1].online = false;
  calls.length = 0;
  await loadNodeLimits(ctx);
  assert.match(state.limits.error, /nd2/);
  assert.deepEqual(calls.map(c => c[0]), ["personal"]);
  state.modal.nodeId = "groq";
  calls.length = 0;
  await loadNodeLimits(ctx);
  assert.deepEqual(calls.map(c => c[0]), ["personal", "groq"]);
  assert.equal(state.limits.data.groq.ok, true);
  assert.equal(state.limits.data.codex.enabled, false);
  state.modal.nodeId = "nd2";
  state.me.limitsRestricted = true;
  nodes[1].online = true;
  calls.length = 0;
  await loadNodeLimits(ctx);
  assert.deepEqual(calls.map(c => c[0]), ["personal"]);
  assert.equal(state.limits.data.agy, undefined);
});

test("Core + mTLS Node: immutable routing, MCP, files, history and disconnect", { timeout: 20000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nd-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const openssl = (...args) => execFileSync("openssl", args, { cwd: root, stdio: "pipe" });
  const issue = name => {
    const key = path.join(root, name + ".key"), cert = path.join(root, name + ".crt");
    openssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
      "-keyout", key, "-subj", "/CN=" + name, "-out", name + ".csr");
    openssl("x509", "-req", "-in", name + ".csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", cert);
    return { key, cert, ca: path.join(root, "ca.crt") };
  };
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
    "-nodes", "-keyout", "ca.key", "-subj", "/CN=test", "-out", "ca.crt");
  const client = issue("node");
  const fingerprint = new X509Certificate(fs.readFileSync(client.cert)).fingerprint256;
  const owner = "123456", other = "654321", internalKey = "x".repeat(48);
  const userBase = path.join(root, "core");
  const adminMetaPath = path.join(root, "meta.json");
  fs.mkdirSync(path.join(userBase, owner), { recursive: true });
  fs.writeFileSync(path.join(userBase, owner, "a.txt"), "input");
  fs.writeFileSync(adminMetaPath, JSON.stringify({ [owner]: { agy: true }, [other]: { agy: true } }));
  let localRuns = 0;
  const local = { listModels: async () => [], getRateLimits: async () => ({ ok: true, origin: "local" }),
    runTurn() { localRuns++; } };
  const app = createChatApiServer({ internalKey, openclawDir: root, openclawConfig: {
    bindings: [{ type: "route", agentId: "exec", match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: owner } } }],
    channels: { telegram: { allowFrom: [owner, other] } } }, dbPath: path.join(root, "db"),
    enableTelegramPoller: false, adminMetaPath, vmOpts: { userBase }, codexEngine: local, agyEngine: local,
    nodeConfig: { ...issue("localhost"), port: 0, nodes: [{ id: "nd2", engines: ["agy"], owners: [owner], fingerprint }] } });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => { app.shutdown(); app.server.close(); });
  const api = async (route, body, status = 200, account = owner) => {
    const r = await fetch("http://127.0.0.1:" + app.server.address().port + "/app/api/" + route, {
      method: body ? "POST" : "GET", body: JSON.stringify(body),
      headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": account, "content-type": "application/json" } });
    const data = await r.json();
    assert.equal(r.status, status, JSON.stringify(data));
    return data;
  };
  const route = { nodeId: "nd2", engine: "agy", mirrorTelegram: false };
  assert.equal((await api("nodes")).nodes[1].online, false);
  await api("sessions", route, 503);
  await api("sessions", route, 403, other);
  assert.equal((await api("nodes", undefined, 200, other)).nodes.length, 1);
  assert.equal((await api("limits?source=agy")).agy.origin, "local");
  await api("limits?source=agy&nodeId=nd2", undefined, 403, other);
  await api("limits?source=agy&nodeId=nd2", undefined, 503);
  const socket = tls.connect({ ...credentials(client), port: app.nodes.listener.address().port,
    host: "127.0.0.1", servername: "localhost" });
  await once(socket, "secureConnect");
  let observed;
  const second = Promise.withResolvers();
  const stop = Promise.withResolvers();
  const agy = {
    listModels: async () => [{ id: "agy/remote", name: "remote" }],
    getRateLimits: async ({ force }) => ({ ok: true, force, origin: "remote" }),
    async abortTurn(key) { stop.resolve({ status: "aborted", text: "halt" }); return key === observed.key; },
    async runTurn({ session, onThreadReady, onDelta, workspaceEnv, attachments }) {
      if (session.engineThreadId) { second.resolve(session.engineThreadId); return stop.promise; }
      const env = workspaceEnv.mcpAmadeus.envMap;
      const mcp = await fetch(env.AMADEUS_LEGACY_API_URL, { method: "POST",
        headers: { authorization: "Bearer " + env.AMADEUS_LEGACY_TOKEN },
        body: JSON.stringify({ action: "list_models" }) });
      observed = { text: fs.readFileSync(attachments[0].absPath, "utf8"), mcp: await mcp.json(), key: session.key };
      const file = await fetch(env.AMADEUS_LEGACY_API_URL, { method: "POST",
        headers: { authorization: "Bearer " + env.AMADEUS_LEGACY_TOKEN },
        body: JSON.stringify({ action: "core_files", operation: "read", file: "a.txt" }) });
      observed.core = await file.json();
      fs.writeFileSync(path.join(workspaceEnv.ownerRoot, "out.txt"), "output");
      onThreadReady({ engineThreadId: "test-thread", engineCwd: "/repo" });
      onDelta("partial");
      return { status: "complete", text: "done\nMEDIA: /repo/out.txt" };
    },
  };
  const link = await serveNode(socket, { id: "nd2", titles: new Map(), userBase: path.join(root, "node"), engines: { agy } });
  const limits = await api("limits?nodeId=nd2&source=agy&refresh=1");
  assert.equal(limits.nodeId, "nd2");
  assert.deepEqual(limits.agy, { enabled: true, ok: true, force: true, origin: "remote" });
  assert.equal((await api("limits?nodeId=nd2&source=codex")).codex.enabled, false);
  await api("sessions", { ...route, engine: "codex" }, 403);
  const { session } = await api("sessions", { ...route, workspace: { mode: "vm", rootId: "personal", relPath: "." } });
  assert.equal(session.nodeId, "nd2");
  assert.equal(session.model, "agy/remote");
  const sessionKey = session.key;
  await api("sessions/patch", { sessionKey, nodeId: "nd1" }, 409);
  assert.throws(() => app.db.rawDb.exec("UPDATE sessions SET node_id = 'nd1'"), /immutable/);
  await api("sessions/send", { sessionKey, message: "hello", attachments: [{ relPath: "a.txt", mime: "text/plain" }] });
  for (let n = 0; n < 150 && app.chatOrchestrator.getActiveRun(sessionKey); n++) await delay(20);
  const history = () => api("sessions/history?key=" + encodeURIComponent(sessionKey));
  const messages = (await history()).messages;
  assert.equal(observed?.text, "input", JSON.stringify(messages));
  assert.equal(observed.mcp.models[0].id, "agy/remote");
  assert.equal(observed.core.text, "input", JSON.stringify(observed.core));
  assert.equal(messages.at(-1).text.trim(), "done");
  assert.equal(messages.at(-1).files.length, 1);
  assert.equal(app.db.getSession(sessionKey, owner).engineThreadId, "test-thread");
  await api("sessions/send", { sessionKey, message: "second" });
  assert.equal(await second.promise, "test-thread");
  assert.equal(await app.chatOrchestrator.abortTurn(sessionKey, owner), true);
  for (let n = 0; n < 150 && app.chatOrchestrator.getActiveRun(sessionKey); n++) await delay(20);
  const beforeClose = (await history()).messages.length;
  assert.equal(beforeClose, messages.length + 2);
  link.close();
  for (let i = 0; i < 50 && app.nodes.lookup(owner, "nd2").online; i++) await delay(10);
  await api("sessions/send", { sessionKey, message: "never replay" }, 503);
  assert.equal((await history()).messages.length, beforeClose);
  assert.equal(localRuns, 0);
});
