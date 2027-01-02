import assert from "node:assert/strict";
import { test } from "node:test";
import tls from "node:tls";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { X509Certificate, randomBytes, createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createChatApiServer } from "./server.mjs";
import { createRelay } from "../kurisu-relay/relay.mjs";
import { normalizeWorkspaceSpec, resolveSandboxHostPath } from "./sandbox.mjs";
import {
  credentials,
  channel,
  droppableCallbacks,
  createTurnLimitTracker,
  createCheckpointThrottle,
  formatLimitFeedbackForAgent,
  MAX_EXEC_COMMAND_CHARS,
} from "./node-wire.mjs";
import { serveNode } from "../amadeus-node/worker.mjs";

test("legacy vm/host workspaces normalize softly while resolveSandboxHostPath resolves /repo and /files in userBase", async t => {
  const userBase = fs.mkdtempSync(path.join(os.tmpdir(), "core-legacy-ws-"));
  t.after(() => fs.rmSync(userBase, { recursive: true, force: true }));
  const owner = "123456";
  const other = "999999";
  const ownerRoot = path.join(userBase, owner);
  fs.mkdirSync(path.join(ownerRoot, "sub"), { recursive: true });
  fs.mkdirSync(path.join(userBase, other), { recursive: true });
  const noteFile = path.join(ownerRoot, "note.txt");
  const nestedFile = path.join(ownerRoot, "sub", "doc.md");
  const secretFile = path.join(userBase, other, "secret.txt");
  fs.writeFileSync(noteFile, "cloud-note");
  fs.writeFileSync(nestedFile, "# Doc");
  fs.writeFileSync(secretFile, "secret");
  try {
    fs.symlinkSync(secretFile, path.join(ownerRoot, "escape.txt"));
  } catch {}

  const pcLeaf = { mode: "pc", bindingId: "b1", deviceLabel: "MyPC", name: "proj" };
  const wsLeaf = { mode: "ws", wsId: "ws1", relPath: "app", name: "app", label: "dev" };
  const legacyVm = { mode: "vm", rootId: "personal", relPath: "sub", absPath: path.join(ownerRoot, "sub"), name: "sub" };
  const legacyHost = { mode: "host", name: "vm Amadeus" };

  assert.deepEqual(normalizeWorkspaceSpec(legacyVm), { mode: "none" });
  assert.deepEqual(normalizeWorkspaceSpec(legacyHost), { mode: "none" });
  assert.deepEqual(normalizeWorkspaceSpec({ mode: "multi", items: [legacyVm, legacyHost] }), { mode: "none" });
  assert.deepEqual(normalizeWorkspaceSpec({ mode: "multi", items: [legacyVm, pcLeaf] }), pcLeaf);
  assert.deepEqual(normalizeWorkspaceSpec({ mode: "multi", items: [legacyHost, wsLeaf] }), wsLeaf);
  assert.deepEqual(
    normalizeWorkspaceSpec({ mode: "multi", items: [legacyVm, pcLeaf, legacyHost, wsLeaf] }),
    { mode: "multi", items: [pcLeaf, wsLeaf] }
  );

  assert.equal(resolveSandboxHostPath({ owner, rawPath: "/repo/note.txt", userBase }), fs.realpathSync(noteFile));
  assert.equal(resolveSandboxHostPath({ owner, rawPath: "/repo/sub/doc.md", userBase }), fs.realpathSync(nestedFile));
  assert.equal(resolveSandboxHostPath({ owner, rawPath: "/files/note.txt", userBase }), fs.realpathSync(noteFile));
  assert.equal(resolveSandboxHostPath({ owner, rawPath: `/repo/../${other}/secret.txt`, userBase }), null);
  if (fs.existsSync(path.join(ownerRoot, "escape.txt"))) {
    assert.equal(resolveSandboxHostPath({ owner, rawPath: "/repo/escape.txt", userBase }), null);
  }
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
      modal: { kind: "new-project", nodeId: "nd1", engine: "codex" },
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
    state.modal = { kind: "new-project", nodeId: "nd1", engine: "codex" };
    assert.match(item("np-node").text, /nd1/);
    state.nodes[1].name = "лёд";
    const iceOpt = item("np-node").options.find((o) => /лёд/.test(o.text));
    assert.ok(iceOpt);
    iceOpt.onActivate();
    assert.match(item("np-node").text, /лёд/);
    assert.equal(item("np-engine").options.filter((o) => !/авто/.test(o.text)).length, 1);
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
          if (cols >= 60) assert.equal(find("np-intro").text, "[читать вступительный промпт проекта: вкл]");
          assert.equal(find("np-intro").label, "читать вступительный промпт проекта: вкл");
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
  assert.deepEqual(calls.filter(c => c[1]), [["codex", "nd1", undefined], ["history", "nd1", undefined], ["agy", "nd2", "1"], ["history", "nd2", "1"]]);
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
      assert.equal(env.AMADEUS_CORE_FILES, undefined);
      const mcp = await fetch(env.AMADEUS_LEGACY_API_URL, { method: "POST",
        headers: { authorization: "Bearer " + env.AMADEUS_LEGACY_TOKEN },
        body: JSON.stringify({ action: "list_models" }) });
      observed = { text: fs.readFileSync(attachments[0].absPath, "utf8"), mcp: await mcp.json(), key: session.key };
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
  assert.deepEqual(session.workspace, { mode: "none" });
  const sessionKey = session.key;
  await api("sessions/patch", { sessionKey, nodeId: "nd1" }, 409);
  assert.throws(() => app.db.rawDb.exec("UPDATE sessions SET node_id = 'nd1'"), /immutable/);
  await api("sessions/send", { sessionKey, message: "hello", attachments: [{ relPath: "a.txt", mime: "text/plain" }] });
  for (let n = 0; n < 150 && app.chatOrchestrator.getActiveRun(sessionKey); n++) await delay(20);
  const history = () => api("sessions/history?key=" + encodeURIComponent(sessionKey));
  const messages = (await history()).messages;
  assert.equal(observed?.text, "input", JSON.stringify(messages));
  assert.equal(observed.mcp.models[0].id, "agy/remote");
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

test("Remote node proxies Upgrade plugin MCP streams, Core guides and plugin uploads", { timeout: 45000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nd-mcp-"));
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
  const owner = "123456", internalKey = "y".repeat(48);
  const userBase = path.join(root, "core");
  const adminMetaPath = path.join(root, "meta.json");
  fs.mkdirSync(path.join(userBase, owner), { recursive: true });
  fs.writeFileSync(adminMetaPath, JSON.stringify({ [owner]: { agy: true } }));
  const local = { listModels: async () => [], getRateLimits: async () => ({ ok: true }), runTurn() {} };
  const app = createChatApiServer({
    internalKey, openclawDir: root,
    openclawConfig: {
      bindings: [{ type: "route", agentId: "exec", match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: owner } } }],
      channels: { telegram: { allowFrom: [owner] } },
    },
    dbPath: path.join(root, "db"), enableTelegramPoller: false, adminMetaPath,
    vmOpts: { userBase }, codexEngine: local, agyEngine: local,
    nodeConfig: { ...issue("localhost"), port: 0, nodes: [{ id: "nd2", engines: ["agy"], owners: [owner], fingerprint }] },
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => { app.shutdown(); app.server.close(); });
  const api = async (route, body, status = 200) => {
    const r = await fetch("http://127.0.0.1:" + app.server.address().port + "/app/api/" + route, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": owner, "content-type": "application/json" },
    });
    const data = await r.json();
    assert.equal(r.status, status, JSON.stringify(data));
    return data;
  };

  // Register a live plugin MCP on Core.
  const reg = await api("plugins/mcp", {
    action: "register", owner, id: "demo-plugin", name: "demo-tool", clientId: "cid-1",
    description: "demo remote tool",
    tools: [{ name: "echo", description: "echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } }],
  });
  assert.ok(reg.key);

  let stopPoller = false;
  const poller = (async () => {
    while (!stopPoller) {
      try {
        const polled = await api("plugins/mcp", { action: "poll", owner, key: reg.key });
        for (const call of polled.calls || []) {
          await api("plugins/mcp", { action: "reply", owner, key: reg.key, callId: call.callId, result: "echo:" + (call.args?.text || "") });
        }
      } catch {}
      await delay(25);
    }
  })();
  t.after(async () => { stopPoller = true; await poller; });

  // Isolated copy of amadeus-pc-mcp.mjs (no sibling persona/ or public/ directory, just like a remote node).
  const isolatedDir = path.join(root, "isolated-mcp");
  fs.mkdirSync(isolatedDir);
  const srcPcMcp = path.join(path.dirname(fileURLToPath(import.meta.url)), "amadeus-pc-mcp.mjs");
  const isolatedPcMcp = path.join(isolatedDir, "amadeus-pc-mcp.mjs");
  fs.copyFileSync(srcPcMcp, isolatedPcMcp);

  const runStdioMcp = (scriptPath, envMap, requests) => new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { PATH: process.env.PATH || "", ...envMap },
    });
    const replies = [];
    let buf = "";
    let stderr = "";
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { proc.kill("SIGTERM"); } catch {}
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(`MCP timeout (${scriptPath}): ${stderr}`)), 25_000);
    proc.stderr.setEncoding("utf8").on("data", d => { stderr += d; });
    proc.stdout.setEncoding("utf8").on("data", chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        replies.push(JSON.parse(line));
        if (replies.length >= requests.length) {
          proc.stdin.end();
          finish(null, replies);
        }
      }
    });
    proc.once("error", finish);
    for (const r of requests) proc.stdin.write(JSON.stringify(r) + "\n");
  });

  const socket = tls.connect({ ...credentials(client), port: app.nodes.listener.address().port,
    host: "127.0.0.1", servername: "localhost" });
  await once(socket, "secureConnect");
  let observed = null;
  const agy = {
    listModels: async () => [{ id: "agy/remote", name: "remote" }],
    getRateLimits: async () => ({ ok: true }),
    async runTurn({ workspaceEnv, onThreadReady }) {
      const demoMcp = workspaceEnv.mcpUser.find(m => m.name === "demo-tool");
      const pluginsMcp = workspaceEnv.mcpUser.find(m => m.name === "plugins");
      const clientsMcp = workspaceEnv.mcpUser.find(m => m.name === "clients");
      const pagesMcp = workspaceEnv.mcpUser.find(m => m.name === "pages");
      assert.ok(demoMcp && pluginsMcp && clientsMcp && pagesMcp, "expected plugin & builtin MCPs");

      // 1. Grant type isolation: upgrade handle cannot POST; POST handle cannot Upgrade.
      const postWithUpgrade = await fetch(demoMcp.envMap.AMADEUS_USER_MCP_URL, {
        method: "POST",
        headers: { authorization: "Bearer " + demoMcp.envMap.AMADEUS_USER_MCP_TOKEN, "content-type": "application/json" },
        body: "{}",
      });
      const upgradeWithPost = await new Promise((resolve) => {
        const u = new URL(workspaceEnv.mcpAmadeus.envMap.AMADEUS_LEGACY_API_URL);
        const req = http.request({
          hostname: u.hostname, port: Number(u.port), path: u.pathname, method: "GET",
          headers: { Connection: "Upgrade", Upgrade: "amadeus-mcp", Authorization: "Bearer " + workspaceEnv.mcpAmadeus.envMap.AMADEUS_LEGACY_TOKEN },
        });
        req.on("response", res => { res.resume(); resolve(res.statusCode); });
        req.on("upgrade", (_r, s) => { s.destroy(); resolve(101); });
        req.on("error", () => resolve(500));
        req.end();
      });

      // 2. Real amadeus-mcp-bridge.mjs over remote node Upgrade tunnel -> Core pluginMcps.serve.
      const bridgeReplies = await runStdioMcp(demoMcp.args[0], demoMcp.envMap, [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", arguments: { text: "привет с ноды" } } },
      ]);

      // 3. Remote guide reads from isolated amadeus-pc-mcp.mjs (no local persona/ or public/).
      const personaReply = await runStdioMcp(isolatedPcMcp, workspaceEnv.mcpAmadeus.envMap, [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_persona", arguments: {} } },
      ]);
      const pagesReply = await runStdioMcp(isolatedPcMcp, pagesMcp.envMap, [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_pages_guide", arguments: {} } },
      ]);
      const clientsReply = await runStdioMcp(isolatedPcMcp, clientsMcp.envMap, [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_client_guide", arguments: {} } },
      ]);
      const pluginsReply = await runStdioMcp(isolatedPcMcp, pluginsMcp.envMap, [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_plugin_guide", arguments: {} } },
      ]);

      // 4. Raw uploads use dedicated paths, including binary files larger than a wire frame.
      const filePath = path.join(isolatedDir, "native.bin");
      const bytes = Buffer.alloc(32 * 1024 * 1024, Buffer.from([0, 255, 128, 1, 13]));
      fs.writeFileSync(filePath, bytes);
      const smallPath = path.join(isolatedDir, "hello.txt");
      fs.writeFileSync(smallPath, "hello");
      const uploads = await runStdioMcp(isolatedPcMcp, pluginsMcp.envMap, [
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "upload_plugin_asset",
          arguments: { id: "demo-plugin", path: "data/test.txt", mime: "text/plain", contentBase64: "aGVsbG8=" } } },
        { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "upload_plugin_native",
          arguments: { id: "demo-plugin", target: "windows-amd64", filePath } } },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "upload_plugin_native",
          arguments: { id: "demo-plugin", target: "darwin-arm64", contentBase64: "aGVsbG8=" } } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "upload_plugin_asset",
          arguments: { id: "demo-plugin", path: "data/file.txt", filePath: smallPath } } },
      ]);
      const probe = (env, route) => fetch(new URL(route, env.AMADEUS_LEGACY_API_URL), {
        method: "POST", headers: { authorization: "Bearer " + env.AMADEUS_LEGACY_TOKEN }, body: "hello",
      });
      const denied = await probe(pagesMcp.envMap, "/internal/plugin-asset-upload?id=demo-plugin&path=test.txt");
      const unknown = await probe(pluginsMcp.envMap, "/internal/other-upload");

      observed = {
        uploads: Object.fromEntries(uploads.map(r => [r.id, JSON.parse(r.result.content[0].text)])),
        expectedHash: createHash("sha256").update(bytes).digest("hex"),
        denied: denied.status, unknown: unknown.status,
        postWithUpgradeStatus: postWithUpgrade.status,
        upgradeWithPostStatus: upgradeWithPost,
        bridgeReplies,
        persona: personaReply[0].result,
        pages: pagesReply[0].result,
        clients: clientsReply[0].result,
        plugins: pluginsReply[0].result,
      };
      onThreadReady({ engineThreadId: "remote-mcp-thread", engineCwd: "/repo" });
      return { status: "complete", text: "ok" };
    },
  };
  const link = await serveNode(socket, { id: "nd2", titles: new Map(), userBase: path.join(root, "node"), engines: { agy } });
  t.after(() => link.close());

  const { session } = await api("sessions", {
    nodeId: "nd2", engine: "agy", mirrorTelegram: false,
    mcps: [
      { bindingId: "amadeus", name: "plugins", builtin: true },
      { bindingId: "amadeus", name: "clients", builtin: true },
      { bindingId: "amadeus", name: "pages", builtin: true },
      { bindingId: "plugin:demo-plugin", name: "demo-tool" },
    ],
  });
  await api("sessions/send", { sessionKey: session.key, message: "test remote mcps" });
  for (let n = 0; n < 1400 && app.chatOrchestrator.getActiveRun(session.key); n++) await delay(25);
  assert.ok(observed, "remote turn should have run");
  const { 1: asset, 2: native, 3: smallNative, 4: fileAsset } = observed.uploads;
  const helloHash = createHash("sha256").update("hello").digest("hex");
  assert.equal(smallNative.binary?.sha256, helloHash, JSON.stringify(smallNative));
  assert.equal(fileAsset.asset?.sha256, helloHash, JSON.stringify(fileAsset));
  assert.equal(asset.ok, true, JSON.stringify(asset));
  assert.equal(asset.asset.path, "data/test.txt");
  assert.equal(asset.asset.sha256, helloHash);
  assert.equal(native.ok, true, JSON.stringify(native));
  assert.equal(native.binary.sha256, observed.expectedHash);
  assert.equal(native.binary.scope, "local");
  assert.equal(observed.denied, 403);
  assert.equal(observed.unknown, 403);
  assert.equal(observed.postWithUpgradeStatus, 502);
  assert.equal(observed.upgradeWithPostStatus, 403);
  assert.equal(observed.bridgeReplies[0].result.serverInfo.name, "demo-tool");
  assert.equal(observed.bridgeReplies[1].result.tools[0].name, "echo");
  assert.equal(observed.bridgeReplies[2].result.content[0].text, "echo:привет с ноды");
  assert.match(observed.persona.content[0].text, /Курису/);
  assert.match(observed.pages.content[0].text, /amadeus/i);
  assert.match(observed.clients.content[0].text, /AmadeusClientHost/);
  assert.match(observed.plugins.content[0].text, /window\.Amadeus/);
  assert.match(observed.plugins.content[0].text, /## 01 · окна/);
  assert.equal(observed.plugins.content.filter(b => b.type === "image" && b.mimeType === "image/webp").length, 2);
});

test("AMADEUS_CORE_ONLY issues nd1 to first enrolled node with node_grants, rejects trustedNative, and prioritizes user's mine node (nd5 over guest nd2)", { timeout: 25000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nd-core-only-mine-"));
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
  const serverCert = issue("localhost");
  const ndCert = issue("nd1");
  const ndFp = new X509Certificate(fs.readFileSync(ndCert.cert)).fingerprint256;

  const admin = "332387588", alice = "364441410", bob = "702443695";
  const internalKey = "z".repeat(48);
  const userBase = path.join(root, "users");
  const adminMetaPath = path.join(root, "admin-users.json");
  fs.mkdirSync(path.join(userBase, alice), { recursive: true });
  fs.mkdirSync(path.join(userBase, bob), { recursive: true });
  fs.writeFileSync(adminMetaPath, JSON.stringify({
    _aclVersion: 1,
    [admin]: { allowed: true, admin: true, codex: true, agy: true, claude: true },
    [alice]: { allowed: true, admin: false, codex: true, agy: true, claude: true },
    [bob]: { allowed: true, admin: false, codex: true, agy: true, claude: true },
  }));

  const prevCoreOnly = process.env.AMADEUS_CORE_ONLY;
  const prevLanNodes = process.env.AMADEUS_LAN_NODES;
  const prevPublicUrl = process.env.AMADEUS_PUBLIC_URL;
  process.env.AMADEUS_CORE_ONLY = "1";
  process.env.AMADEUS_LAN_NODES = "1";
  process.env.AMADEUS_PUBLIC_URL = "http://127.0.0.1:24781";
  t.after(() => {
    if (prevCoreOnly === undefined) delete process.env.AMADEUS_CORE_ONLY;
    else process.env.AMADEUS_CORE_ONLY = prevCoreOnly;
    if (prevLanNodes === undefined) delete process.env.AMADEUS_LAN_NODES;
    else process.env.AMADEUS_LAN_NODES = prevLanNodes;
    if (prevPublicUrl === undefined) delete process.env.AMADEUS_PUBLIC_URL;
    else process.env.AMADEUS_PUBLIC_URL = prevPublicUrl;
  });

  // 1. Any trustedNative nodeConfig entry is unconditionally rejected.
  assert.throws(() => createChatApiServer({
    internalKey, stateDir: root, dbPath: path.join(root, "bad.db"),
    enableTelegramPoller: false, adminMetaPath, vmOpts: { userBase }, baseOwner: admin,
    nodeConfig: { ...serverCert, port: 0, nodes: [{ id: "nd1", engines: ["codex"], owners: [admin], fingerprint: ndFp, trustedNative: true }] },
  }), /invalid Amadeus node config/);

  // 2. Boot Core-only without local nd1; first enrolled node receives nd1 and uses node_grants.
  const app = createChatApiServer({
    internalKey, stateDir: root, dbPath: path.join(root, "core.db"),
    enableTelegramPoller: false, adminMetaPath, vmOpts: { userBase }, baseOwner: admin,
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const coreUrl = "http://127.0.0.1:" + app.server.address().port;
  const { publicApi } = createRelay({
    dataDir: root, adminKey: "r".repeat(48), chatApiKey: internalKey, chatApiPort: app.server.address().port,
  });
  publicApi.listen(0, "127.0.0.1");
  await once(publicApi, "listening");
  const relayUrl = "http://127.0.0.1:" + publicApi.address().port;
  const openStreams = [];
  t.after(() => {
    for (const reader of openStreams) { try { reader.cancel(); } catch {} }
    publicApi.closeAllConnections();
    publicApi.close();
    app.shutdown();
    app.server.closeAllConnections();
    app.server.close();
  });

  const reqCore = async (actor, routePath, body, status = 200) => {
    const r = await fetch(coreUrl + routePath, {
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
      headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": actor, "content-type": "application/json" },
    });
    const data = await r.json();
    assert.equal(r.status, status, `${routePath}: ${JSON.stringify(data)}`);
    return data;
  };

  async function pairAndConnect(nodeOwner, expectedId, engines) {
    const issued = await reqCore(admin, "/admin/api/nodes", { owner: nodeOwner, action: "issue" });
    const token = new URL(issued.invitation).hash.slice(1);
    const key = randomBytes(32).toString("base64url");
    const pairRes = await fetch(relayUrl + "/app/node/v4/pair", {
      method: "POST",
      body: JSON.stringify({ token, key }),
    });
    assert.equal(pairRes.status, 200);
    const paired = await pairRes.json();
    assert.deepEqual(paired, { id: expectedId, owner: nodeOwner });

    const stream = await fetch(relayUrl + "/app/node/v4/connect", {
      method: "POST",
      headers: { authorization: "Bearer " + key },
    });
    assert.equal(stream.status, 200);
    const session = stream.headers.get("x-node-session");
    const reader = stream.body.getReader();
    openStreams.push(reader);

    const sendPacket = async (seq, payload) => {
      const res = await fetch(relayUrl + "/app/node/v4/data", {
        method: "POST",
        body: JSON.stringify(payload) + "\n",
        headers: { authorization: "Bearer " + session, "x-node-sequence": String(seq) },
      });
      assert.equal(res.status, 204);
    };

    await sendPacket(0, { id: "h1", method: "hello", args: { id: expectedId, engines, shared: true, version: 1 } });

    let seq = 1;
    let buf = "";
    (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += Buffer.from(value).toString("utf8");
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "engine") {
              const { engine, op } = msg.args;
              let reply = {};
              if (op === "listModels") {
                reply = [{ id: engine === "agy" ? `agy/m-${expectedId}` : engine === "claude" ? `claude/m-${expectedId}` : `openai/m-${expectedId}`, name: expectedId, isDefault: true }];
              } else if (op === "getRateLimits") {
                reply = { ok: true, origin: expectedId };
              }
              await sendPacket(seq++, { id: msg.id, value: reply });
            }
          }
        }
      } catch {}
    })();

    for (let i = 0; i < 50 && !app.nodes.inspect(nodeOwner, expectedId)?.online; i++) await delay(20);
    assert.equal(app.nodes.inspect(nodeOwner, expectedId)?.online, true);
  }

  // First node on AMADEUS_CORE_ONLY=1 gets nd1!
  await pairAndConnect(alice, "nd1", ["codex", "agy"]);
  assert.equal(app.nodes.access.holder("nd1"), alice);
  assert.deepEqual(app.nodes.lookup(alice, "nd1"), { id: "nd1", online: true, engines: ["agy", "codex"], mine: true });
  // Bob does NOT automatically inherit access to enrolled nd1 despite baseOwner/adminMeta codex:true!
  assert.equal(app.nodes.inspect(bob, "nd1"), null);
  assert.throws(() => app.nodes.lookup(bob, "nd1"), /нет доступа/);

  // Alice grants codex on nd1 to Bob via node_grants (identical to nd2+)
  await reqCore(alice, "/admin/api/node-access", { action: "grant", id: "nd1", target: bob, engine: "codex", enabled: true });
  assert.deepEqual(app.nodes.lookup(bob, "nd1"), { id: "nd1", online: true, engines: ["codex"], mine: false });
  await reqCore(alice, "/admin/api/node-access", { action: "grant", id: "nd1", target: bob, engine: "codex", enabled: false });
  assert.equal(app.nodes.inspect(bob, "nd1"), null);

  // Enroll nd2 for Alice (guest codex shared with Bob), skip to num=4 so Bob's own node becomes nd5!
  await pairAndConnect(alice, "nd2", ["codex"]);
  await reqCore(alice, "/admin/api/node-access", { action: "grant", id: "nd2", target: bob, engine: "codex", enabled: true });
  app.db.rawDb.exec("INSERT INTO node_enrollments (num, owner, expires, revoked) VALUES (4, '364441410', 0, 1)");
  await pairAndConnect(bob, "nd5", ["codex", "agy", "claude"]);

  // Bob sees his own nd5 (mine: true) sorted BEFORE guest nd2 (mine: false)
  const bobNodes = (await reqCore(bob, "/app/api/nodes")).nodes;
  assert.deepEqual(bobNodes.map(n => [n.id, n.mine]), [["nd5", true], ["nd2", false]]);

  // Default models, limits, and new dialog creation without explicit nodeId pick Bob's own nd5 over guest nd2!
  const bobModels = await reqCore(bob, "/app/api/models");
  assert.equal(bobModels.nodeId, "nd5");
  const bobLimits = await reqCore(bob, "/app/api/limits?source=codex");
  assert.equal(bobLimits.nodeId, "nd5");
  assert.equal(bobLimits.codex.origin, "nd5");

  const { session: bobDefaultSess } = await reqCore(bob, "/app/api/sessions", { title: "Bob default", mirrorTelegram: false });
  assert.equal(bobDefaultSess.nodeId, "nd5");

  const { session: bobAgySess } = await reqCore(bob, "/app/api/sessions", { title: "Bob agy", engine: "agy", mirrorTelegram: false });
  assert.equal(bobAgySess.nodeId, "nd5");
  assert.equal(bobAgySess.engine, "agy");
});

test("Turn limit tracker bounds oversized commands/execs, throttles checkpoints and formats agent feedback", async () => {
  const tracker = createTurnLimitTracker({ maxExecs: 12, maxExecsBytes: 24_000 });
  const execs = [];
  const hugeCmd = `/bin/bash -lc 'echo ${"A".repeat(36_000)} >> out.b64'`;
  tracker.pushExec(execs, { command: hugeCmd, cwd: "/repo", exitCode: 0, output: "ok" });
  assert.equal(execs.length, 1);
  assert.ok(execs[0].command.length <= MAX_EXEC_COMMAND_CHARS);
  assert.match(execs[0].command, /обрезано Amadeus/);

  for (let i = 0; i < 18; i++) {
    tracker.pushExec(execs, { command: `cmd-${i} ${"x".repeat(800)}`, cwd: "/repo", exitCode: 0, output: "y".repeat(2000) });
  }
  assert.ok(execs.length <= 12, `expected <= 12 execs, got ${execs.length}`);
  const totalChars = execs.reduce((sum, e) => sum + e.command.length + e.output.length + e.cwd.length, 0);
  assert.ok(totalChars <= 24_000, `expected <= 24000 chars, got ${totalChars}`);

  tracker.recordWireDrop("oversize", "onCheckpoint", 5 * 1024 * 1024);
  const notices = tracker.getNotices();
  assert.equal(notices.length, 3);
  assert.match(notices[0], /4096 символов/);
  assert.match(notices[1], /защитный бюджет/);
  assert.match(notices[2], /ограничителем канала ноды/);

  const feedback = formatLimitFeedbackForAgent(notices);
  assert.match(feedback, /обратная связь по защитным ограничителям/);
  assert.match(feedback, /4096 символов/);

  // Checkpoint throttle: leading emit immediately, burst coalesced into one trailing emit, cancel drops pending.
  let emits = 0;
  const throttle = createCheckpointThrottle(() => { emits++; }, { minIntervalMs: 60 });
  throttle.trigger();
  assert.equal(emits, 1);
  throttle.trigger();
  throttle.trigger();
  throttle.trigger();
  assert.equal(emits, 1);
  await delay(90);
  assert.equal(emits, 2);
  throttle.trigger();
  throttle.cancel();
  await delay(90);
  assert.equal(emits, 2);
});

test("Node wire drops oversized/backpressured streaming progress without killing concurrent turns and feeds back to agent", { timeout: 25000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nd-backpressure-"));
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
  const serverCert = issue("localhost");
  const nodeCert = issue("nd2");
  const fp = new X509Certificate(fs.readFileSync(nodeCert.cert)).fingerprint256;

  // 1. Direct channel test: droppable notify ignores backpressure/oversize without destroying socket.
  let fakeDestroyed = false;
  let fakeWritableLength = 0;
  let onData = null;
  let onClose = null;
  const written = [];
  const fakeSocket = {
    get destroyed() { return fakeDestroyed; },
    get writableLength() { return fakeWritableLength; },
    setEncoding() {},
    setTimeout() {},
    on(ev, fn) { if (ev === "data") onData = fn; },
    once(ev, fn) { if (ev === "close") onClose = fn; },
    write(chunk) { written.push(chunk); return true; },
    destroy() {
      if (fakeDestroyed) return;
      fakeDestroyed = true;
      onClose?.();
    },
  };
  let capturedNotify;
  const ch = channel(fakeSocket, (method, _a, notify) => {
    capturedNotify = notify;
    if (method === "big") return { blob: "y".repeat(6000) };
    if (method === "ping") return { pong: true };
    return new Promise(() => {});
  }, () => {}, { max: 4096, notifyHighWater: 512, droppableMaxBytes: 256 });
  t.after(() => ch.close());
  onData(JSON.stringify({ id: "req-1", method: "engine", args: {} }) + "\n");
  await delay(10);
  assert.equal(typeof capturedNotify, "function");
  assert.equal(capturedNotify("onStatus", ["ok"], { droppable: true }).ok, true);
  fakeWritableLength = 600;
  const bpRes = capturedNotify("onCheckpoint", ["big"], { droppable: true });
  assert.equal(bpRes.dropped, true);
  assert.equal(bpRes.reason, "backpressure");
  assert.equal(fakeDestroyed, false);
  fakeWritableLength = 0;
  const osRes = capturedNotify("onCheckpoint", ["x".repeat(400)], { droppable: true });
  assert.equal(osRes.dropped, true);
  assert.equal(osRes.reason, "oversize");
  assert.equal(fakeDestroyed, false);
  // Non-snapshot events must not be droppable.
  assert.equal(droppableCallbacks.has("onTitle"), false);
  assert.equal(droppableCallbacks.has("onTokenUsage"), false);
  assert.equal(droppableCallbacks.has("onTool"), false);
  assert.equal(droppableCallbacks.has("onCheckpoint"), true);
  // Oversized final response returns per-request error without destroying the shared socket.
  onData(JSON.stringify({ id: "req-big", method: "big", args: {} }) + "\n");
  await delay(10);
  assert.equal(fakeDestroyed, false);
  const bigReply = written.map(l => JSON.parse(l)).find(m => m.id === "req-big");
  assert.match(bigReply?.error || "", /превышен лимит размера сообщения ноды/);
  onData(JSON.stringify({ id: "req-ok", method: "ping", args: {} }) + "\n");
  await delay(10);
  const pingReply = written.map(l => JSON.parse(l)).find(m => m.id === "req-ok");
  assert.deepEqual(pingReply?.value, { pong: true });

  const owner = "123456", internalKey = "w".repeat(48);
  const userBase = path.join(root, "core");
  const adminMetaPath = path.join(root, "meta.json");
  fs.mkdirSync(path.join(userBase, owner), { recursive: true });
  fs.writeFileSync(adminMetaPath, JSON.stringify({ [owner]: { codex: true, agy: true } }));
  const local = { listModels: async () => [], getRateLimits: async () => ({ ok: true }), runTurn() {} };
  const app = createChatApiServer({
    internalKey, openclawDir: root,
    openclawConfig: {
      bindings: [{ type: "route", agentId: "exec", match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: owner } } }],
      channels: { telegram: { allowFrom: [owner] } },
    },
    dbPath: path.join(root, "db"), enableTelegramPoller: false, adminMetaPath,
    vmOpts: { userBase }, codexEngine: local, agyEngine: local,
    nodeConfig: { ...serverCert, port: 0, nodes: [{ id: "nd2", engines: ["codex"], owners: [owner], fingerprint: fp }] },
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => { app.shutdown(); app.server.close(); });

  const api = async (route, body, status = 200) => {
    const r = await fetch("http://127.0.0.1:" + app.server.address().port + "/app/api/" + route, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": owner, "content-type": "application/json" },
    });
    const data = await r.json();
    assert.equal(r.status, status, JSON.stringify(data));
    return data;
  };

  const socket = tls.connect({
    ...credentials(nodeCert), port: app.nodes.listener.address().port, host: "127.0.0.1", servername: "localhost",
  });
  await once(socket, "secureConnect");

  const promptsSeen = [];
  const otherReady = Promise.withResolvers();
  const codex = {
    listModels: async () => [{ id: "openai/gpt-test", name: "test", isDefault: true }],
    getRateLimits: async () => ({ ok: true }),
    async runTurn({ session, text, onThreadReady, onCheckpoint, onStatus }) {
      promptsSeen.push({ key: session.key, text });
      onThreadReady({ engineThreadId: `thr-${session.key}`, engineCwd: "/repo" });
      if (text.includes("trigger-oversize")) {
        // Emit an oversized >4 MiB checkpoint snapshot; worker must drop it without killing the TLS link.
        onCheckpoint({ text: "partial", tools: ["bash"], execs: [{ command: "x".repeat(5 * 1024 * 1024), cwd: "/repo", exitCode: 0, output: "" }], diffs: [] });
        onStatus("still alive");
        otherReady.resolve();
        await delay(50);
        return { status: "complete", text: "heavy-ok", tools: ["bash"], execs: [], diffs: [] };
      }
      if (text.includes("concurrent-peer")) {
        await otherReady.promise;
        return { status: "complete", text: "peer-ok", tools: [], execs: [], diffs: [] };
      }
      return { status: "complete", text: "followup-ok", tools: [], execs: [], diffs: [] };
    },
  };

  const link = await serveNode(socket, { id: "nd2", shared: true, titles: new Map(), userBase: path.join(root, "node"), engines: { codex } });
  t.after(() => link.close());

  const { session: sessA } = await api("sessions", { nodeId: "nd2", engine: "codex", mirrorTelegram: false });
  const { session: sessB } = await api("sessions", { nodeId: "nd2", engine: "codex", mirrorTelegram: false });

  await Promise.all([
    api("sessions/send", { sessionKey: sessA.key, message: "trigger-oversize" }),
    api("sessions/send", { sessionKey: sessB.key, message: "concurrent-peer" }),
  ]);
  for (let i = 0; i < 200 && (app.chatOrchestrator.getActiveRun(sessA.key) || app.chatOrchestrator.getActiveRun(sessB.key)); i++) {
    await delay(20);
  }

  // Both turns succeeded and the node remained online despite the 5 MiB checkpoint drop.
  assert.equal(app.nodes.lookup(owner, "nd2").online, true);
  const histA = (await api("sessions/history?key=" + encodeURIComponent(sessA.key))).messages;
  const histB = (await api("sessions/history?key=" + encodeURIComponent(sessB.key))).messages;
  assert.equal(histA.at(-1).text.trim(), "heavy-ok");
  assert.equal(histB.at(-1).text.trim(), "peer-ok");

  // Next turn in sessA receives automatic one-shot limiter feedback so the agent learns what it did wrong.
  await api("sessions/send", { sessionKey: sessA.key, message: "second-turn" });
  for (let i = 0; i < 150 && app.chatOrchestrator.getActiveRun(sessA.key); i++) await delay(20);
  const secondPrompt = promptsSeen.find(p => p.key === sessA.key && p.text.includes("second-turn"));
  assert.ok(secondPrompt, "expected second turn prompt");
  assert.match(secondPrompt.text, /обратная связь по защитным ограничителям/);
  assert.match(secondPrompt.text, /ограничителем канала ноды/);

  // Third turn in sessA does NOT repeat the consumed feedback.
  await api("sessions/send", { sessionKey: sessA.key, message: "third-turn" });
  for (let i = 0; i < 150 && app.chatOrchestrator.getActiveRun(sessA.key); i++) await delay(20);
  const thirdPrompt = promptsSeen.find(p => p.key === sessA.key && p.text.includes("third-turn"));
  assert.ok(thirdPrompt, "expected third turn prompt");
  assert.doesNotMatch(thirdPrompt.text, /обратная связь по защитным ограничителям/);
});
