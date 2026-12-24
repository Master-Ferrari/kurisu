import assert from "node:assert/strict";
import { test } from "node:test";
import tls from "node:tls";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { X509Certificate } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createChatApiServer } from "./server.mjs";
import { coreFiles } from "./core-files.mjs";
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

test("Remote node proxies Upgrade plugin MCP streams and Core fallback guides", { timeout: 25000 }, async t => {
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
    const timer = setTimeout(() => finish(new Error(`MCP timeout (${scriptPath}): ${stderr}`)), 12_000);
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

      observed = {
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
  for (let n = 0; n < 300 && app.chatOrchestrator.getActiveRun(session.key); n++) await delay(25);
  assert.ok(observed, "remote turn should have run");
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

test("AMADEUS_CORE_ONLY + trusted native nd1: mTLS, access, shared storage, vm/host workspaces and spoofing rejection", { timeout: 25000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nd1-trusted-"));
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
  const nd1Cert = issue("nd1");
  const nd2Cert = issue("nd2");
  const nd1Fp = new X509Certificate(fs.readFileSync(nd1Cert.cert)).fingerprint256;
  const nd2Fp = new X509Certificate(fs.readFileSync(nd2Cert.cert)).fingerprint256;

  const admin = "332387588", baseOwner = "364441410", regular = "702443695", noCodex = "7924698326";
  const internalKey = "z".repeat(48);
  const sharedUserBase = path.join(root, "users");
  const adminMetaPath = path.join(root, "admin-users.json");
  fs.mkdirSync(path.join(sharedUserBase, regular, "sub"), { recursive: true });
  fs.mkdirSync(path.join(sharedUserBase, admin), { recursive: true });
  fs.mkdirSync(path.join(sharedUserBase, baseOwner), { recursive: true });
  fs.writeFileSync(path.join(sharedUserBase, regular, "input.txt"), "shared-input");
  fs.writeFileSync(adminMetaPath, JSON.stringify({
    _aclVersion: 1,
    [admin]: { allowed: true, admin: true, exec: true, codex: true, agy: true },
    [baseOwner]: { allowed: true, admin: true, exec: true, codex: true, agy: true },
    [regular]: { allowed: true, admin: false, exec: true, codex: true, agy: true },
    [noCodex]: { allowed: true, admin: false, exec: true, codex: false, agy: true },
  }));

  const prevCoreOnly = process.env.AMADEUS_CORE_ONLY;
  process.env.AMADEUS_CORE_ONLY = "1";
  t.after(() => {
    if (prevCoreOnly === undefined) delete process.env.AMADEUS_CORE_ONLY;
    else process.env.AMADEUS_CORE_ONLY = prevCoreOnly;
  });

  // 1. Reject nd1 without trustedNative: true, reject trustedNative on non-nd1, reject non-loopback host for trustedNative.
  for (const badConfig of [
    { ...serverCert, port: 0, nodes: [{ id: "nd1", engines: ["codex"], owners: [admin], fingerprint: nd1Fp }] },
    { ...serverCert, port: 0, nodes: [{ id: "nd2", engines: ["codex"], owners: [admin], fingerprint: nd2Fp, trustedNative: true }] },
    { ...serverCert, host: "0.0.0.0", port: 0, nodes: [{ id: "nd1", engines: ["codex"], fingerprint: nd1Fp, trustedNative: true }] },
  ]) {
    assert.throws(() => createChatApiServer({
      internalKey, stateDir: root, dbPath: path.join(root, "bad-" + Math.random() + ".db"),
      enableTelegramPoller: false, adminMetaPath, vmOpts: { userBase: sharedUserBase }, baseOwner,
      nodeConfig: badConfig,
    }), /invalid Amadeus node config/);
  }

  // 2. Boot Core-only with trustedNative nd1 + regular untrusted nd2 over loopback mTLS.
  const app = createChatApiServer({
    internalKey, stateDir: root, dbPath: path.join(root, "core.db"),
    enableTelegramPoller: false, adminMetaPath, vmOpts: { userBase: sharedUserBase }, baseOwner,
    nodeConfig: {
      ...serverCert, host: "127.0.0.1", port: 0,
      nodes: [
        { id: "nd1", engines: ["codex", "agy"], fingerprint: nd1Fp, trustedNative: true },
        { id: "nd2", engines: ["codex"], owners: [regular], fingerprint: nd2Fp },
      ],
    },
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => { app.shutdown(); app.server.close(); });

  const api = async (route, body, status = 200, account = regular) => {
    const r = await fetch("http://127.0.0.1:" + app.server.address().port + "/app/api/" + route, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": account, "content-type": "application/json" },
    });
    const data = await r.json();
    assert.equal(r.status, status, JSON.stringify(data));
    return data;
  };

  // Offline nd1 should be visible but offline, and block turns with 503.
  const offlineNodes = (await api("nodes", undefined, 200, regular)).nodes;
  assert.equal(offlineNodes.find(n => n.id === "nd1")?.online, false);
  await api("sessions", { nodeId: "nd1", engine: "codex", mirrorTelegram: false }, 503, regular);

  // Untrusted nd2 claiming trustedNative is rejected by worker validation & Core hello check.
  await assert.rejects(
    serveNode(
      tls.connect({ ...credentials(nd2Cert), port: app.nodes.listener.address().port, host: "127.0.0.1", servername: "localhost" }),
      { id: "nd2", shared: true, trustedNative: true, titles: new Map(), userBase: sharedUserBase, engines: { codex: {} } }
    ),
    /trustedNative is only allowed/
  );

  // Connect real trusted native nd1 over mTLS with sharedStorage and allowHost.
  const socket = tls.connect({
    ...credentials(nd1Cert), port: app.nodes.listener.address().port, host: "127.0.0.1", servername: "localhost",
  });
  await once(socket, "secureConnect");
  const seenTurns = [];
  const makeStubEngine = (name) => ({
    maxConcurrency: 3,
    flexibleAgy: name === "agy",
    listModels: async () => [{ id: name === "agy" ? "agy/test" : "openai/gpt-test", name: "test", isDefault: true }],
    getRateLimits: async () => ({ ok: true, origin: "native-nd1" }),
    async runTurn({ session, workspaceEnv, attachments, onThreadReady }) {
      seenTurns.push({
        owner: session.owner,
        engine: name,
        cwd: workspaceEnv.cwd,
        unsandboxed: workspaceEnv.unsandboxed,
        mounts: workspaceEnv.mounts,
        workspaceHint: workspaceEnv.workspaceHint,
        attachments: attachments.map(a => a.absPath),
        hasCoreFilesFlag: Boolean(workspaceEnv.mcpAmadeus?.envMap?.AMADEUS_CORE_FILES),
      });
      fs.writeFileSync(path.join(workspaceEnv.ownerRoot, "reply.txt"), "from-nd1");
      onThreadReady({ engineThreadId: `${name}-thread-${seenTurns.length}`, engineCwd: workspaceEnv.cwd });
      return { status: "complete", text: "ok\nMEDIA: /repo/reply.txt" };
    },
  });

  const link = await serveNode(socket, {
    id: "nd1", shared: true, trustedNative: true, sharedStorage: true, allowHost: true,
    hostOwners: [admin, baseOwner], titles: new Map(), userBase: sharedUserBase,
    engines: { codex: makeStubEngine("codex"), agy: makeStubEngine("agy") },
  });
  t.after(() => link.close());

  // Check permissions: regular gets codex+agy, noCodex gets only agy, agyCeiling reflects flexibleAgy.
  const regNd1 = (await api("nodes", undefined, 200, regular)).nodes.find(n => n.id === "nd1");
  assert.deepEqual(regNd1, { id: "nd1", online: true, engines: ["codex", "agy"] });
  const noCodexNd1 = (await api("nodes", undefined, 200, noCodex)).nodes.find(n => n.id === "nd1");
  assert.deepEqual(noCodexNd1, { id: "nd1", online: true, engines: ["agy"] });
  assert.equal(app.nodes.agyCeiling("nd1"), Infinity);
  assert.equal(app.nodes.isTrustedNative("nd1"), true);

  // Regular user with personal VM subpath workspace + shared attachment -> sandboxed (/repo/sub), no exchange-* clutter.
  const { session: regSess } = await api("sessions", {
    nodeId: "nd1", engine: "codex", mirrorTelegram: false,
    workspace: { mode: "vm", rootId: "personal", relPath: "sub", absPath: path.join(sharedUserBase, regular, "sub") },
  }, 200, regular);
  await api("sessions/send", {
    sessionKey: regSess.key, message: "hi", attachments: [{ relPath: "input.txt", mime: "text/plain" }],
  }, 200, regular);
  for (let i = 0; i < 150 && app.chatOrchestrator.getActiveRun(regSess.key); i++) await delay(20);

  assert.equal(seenTurns.length, 1);
  assert.equal(seenTurns[0].unsandboxed, false);
  assert.equal(seenTurns[0].cwd, "/repo/sub");
  assert.equal(seenTurns[0].hasCoreFilesFlag, false);
  assert.match(seenTurns[0].workspaceHint, /Amadeus VM workspace: \/repo\/sub/);
  assert.equal(seenTurns[0].attachments[0], fs.realpathSync(path.join(sharedUserBase, regular, "input.txt")));
  assert.equal(fs.readdirSync(path.join(sharedUserBase, regular)).some(n => n.startsWith("exchange-")), false);
  const regHist = await api("sessions/history?key=" + encodeURIComponent(regSess.key), undefined, 200, regular);
  assert.equal(regHist.messages.at(-1).files.length, 1);
  assert.equal(regHist.messages.at(-1).files[0].name, "reply.txt");

  // Regular user attempting mode: "host" is stripped/sandboxed (never unsandboxed).
  const { session: regHostAttempt } = await api("sessions", {
    nodeId: "nd1", engine: "codex", mirrorTelegram: false,
    workspace: { mode: "host", name: "vm Amadeus" },
  }, 200, regular);
  await api("sessions/send", { sessionKey: regHostAttempt.key, message: "try host" }, 200, regular);
  for (let i = 0; i < 150 && app.chatOrchestrator.getActiveRun(regHostAttempt.key); i++) await delay(20);
  assert.equal(seenTurns[1].unsandboxed, false);

  // Admin with mode: "host" on trusted native nd1 runs unsandboxed with host cwd.
  const { session: adminHostSess } = await api("sessions", {
    nodeId: "nd1", engine: "codex", mirrorTelegram: false,
    workspace: { mode: "host", name: "vm Amadeus" },
  }, 200, admin);
  await api("sessions/send", { sessionKey: adminHostSess.key, message: "host turn" }, 200, admin);
  for (let i = 0; i < 150 && app.chatOrchestrator.getActiveRun(adminHostSess.key); i++) await delay(20);
  assert.equal(seenTurns[2].unsandboxed, true);
  assert.equal(seenTurns[2].cwd, path.join(sharedUserBase, admin));
  assert.match(seenTurns[2].workspaceHint, /Amadeus host VM workspace/);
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

test("native node release manager verifies Hub bundles, switches versions, rolls back failed trials, and cleans old releases", async t => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { createNativeReleaseManager } = await import("../amadeus-node/native-release.mjs");
  const { pack } = await import("../amadeus-node/docker/pack.mjs");

  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pubB64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-native-rel-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const baseDir = path.join(root, "node");
  const releasesDir = path.join(baseDir, "releases");
  fs.mkdirSync(path.join(baseDir, "services/amadeus-node"), { recursive: true });
  fs.mkdirSync(path.join(baseDir, "services/amadeus-chat-api/persona"), { recursive: true });
  fs.mkdirSync(path.join(baseDir, "services/amadeus-chat-api/public"), { recursive: true });
  fs.writeFileSync(path.join(baseDir, "services/amadeus-node/node-version.mjs"), "export const NODE_VERSION = 100;\n");
  fs.writeFileSync(path.join(baseDir, "services/amadeus-chat-api/persona/kurisu.md"), "persona-v1\n");
  fs.writeFileSync(path.join(baseDir, "services/amadeus-chat-api/public/framemono-guide.html"), "<html>guide</html>\n");

  const servicesRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const commit = "a".repeat(40);
  const b101 = pack(101, commit, privateKey, {}, servicesRoot).toString("base64");
  const b102 = pack(102, commit, privateKey, {}, servicesRoot).toString("base64");

  // 1. Initial boot uses bundled version 100.
  const m1 = createNativeReleaseManager({ baseDir, releasesDir, publicKey: pubB64 });
  const r1 = m1.boot();
  assert.equal(r1.version, 100);
  assert.equal(r1.isTrial, false);
  assert.equal(r1.runtimeRoot, path.join(baseDir, "services"));

  // Reject tampered signature and mismatched target version.
  assert.throws(() => m1.stage(101, Buffer.from("{\"data\":\"eA==\",\"signature\":\"eA==\"}").toString("base64")), /signature/i);
  assert.throws(() => m1.stage(105, b101), /mismatch/i);

  // 2. Stage & apply v101 -> next boot extracts v101 as trial with static assets copied.
  assert.equal(m1.stage(101, b101), 101);
  assert.equal(m1.apply(101), 101);

  const m2 = createNativeReleaseManager({ baseDir, releasesDir, publicKey: pubB64 });
  const r2 = m2.boot();
  assert.equal(r2.version, 101);
  assert.equal(r2.isTrial, true);
  assert.equal(r2.runtimeRoot, path.join(releasesDir, "v101"));
  assert.equal(fs.readFileSync(path.join(r2.runtimeRoot, "amadeus-chat-api/persona/kurisu.md"), "utf8"), "persona-v1\n");
  assert.equal(fs.readFileSync(path.join(r2.runtimeRoot, "amadeus-chat-api/public/framemono-guide.html"), "utf8"), "<html>guide</html>\n");
  assert.ok(fs.existsSync(path.join(r2.runtimeRoot, "amadeus-node/worker.mjs")));
  m2.markReady(101);

  // 3. Stage & apply v102, simulate crash before markReady -> next boot rolls back to v101 and won't loop on v102.
  assert.equal(m2.stage(102, b102), 102);
  assert.equal(m2.apply(102), 102);

  const m3 = createNativeReleaseManager({ baseDir, releasesDir, publicKey: pubB64 });
  const r3 = m3.boot();
  assert.equal(r3.version, 102);
  assert.equal(r3.isTrial, true);
  // Crash before markReady(102)!

  // Also leave stale files to verify cleanup.
  fs.writeFileSync(path.join(releasesDir, "release-99"), "old");
  fs.mkdirSync(path.join(releasesDir, "v99"), { recursive: true });

  const m4 = createNativeReleaseManager({ baseDir, releasesDir, publicKey: pubB64 });
  const r4 = m4.boot();
  assert.equal(r4.version, 101);
  assert.equal(r4.isTrial, false);
  assert.equal(m4.stage(102, b102), 0);
  assert.equal(fs.existsSync(path.join(releasesDir, "release-99")), false);
  assert.equal(fs.existsSync(path.join(releasesDir, "v99")), false);
  assert.equal(fs.existsSync(path.join(releasesDir, "v102")), false);
});
