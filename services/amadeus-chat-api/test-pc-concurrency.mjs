import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createPcScheduler } from "./pc-scheduler.mjs";
import { createPcWorkspaceProxy } from "./pc-workspace-proxy.mjs";
import { createPcApprovals } from "./pc-approvals.mjs";

test("PC slots bypass busy devices, rotate chats, cancel waiters and release on error", async () => {
  const schedule = createPcScheduler();
  const hold = Promise.withResolvers();
  const log = [];
  const slots = [["io", 8], ["search", 2]];
  const start = (chat, value, signal) => schedule(chat, slots, signal, async () => {
    log.push(value);
    await hold.promise;
    if (!value) throw Error("failed");
  });
  const ac = new AbortController();
  const all = Promise.allSettled([start("a", 0), start("a", 1), start("a", 2),
    start("a", 3), start("b", 4), start("c", 5, ac.signal)]);
  await schedule("a", [["other", 1]], null, () => log.push(6));
  assert.deepEqual(log, [0, 1, 6]);
  ac.abort();
  hold.resolve();
  assert.deepEqual((await all).map(r => r.status === "fulfilled"), [false, true, true, true, true, false]);
  // Chat a took the independent slot (6), so b is next in the rotation.
  assert.deepEqual(log, [0, 1, 6, 4, 2, 3]);
  await schedule("a", [["search", 2, 2]], null, () => {});
});

async function setup(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pc-slots-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const deviceId = "12345678-1234-1234-1234-123456789abc";
  const dir = path.join(root, deviceId);
  const shares = ["s_aaaaaaaa", "s_bbbbbbbb"].map((id, i) => ({ id, localPath: "C:/project" + i }));
  for (const { id } of shares) await fs.mkdir(path.join(dir, "project", id), { recursive: true });
  const proxy = createPcWorkspaceProxy({ mountsRoot: root, ...options,
    pilot: async () => ({ devices: [{ id: deviceId, multiShare: true, shares }] }) });
  const scope = (sessionKey, i = 0) => ({ owner: "123", sessionKey, deviceId, shareId: shares[i].id });
  return { proxy, dir, scope, deviceId };
}

test("PC concurrent edits preserve independent changes and reject stale versions", async t => {
  const { proxy, scope } = await setup(t);
  const run = (id, tool, args) => proxy.executeTool(scope(id), tool, { path: "file", ...args });
  assert.equal((await run("a", "write", { content: "ab", expectedSha256: "missing" })).ok, true);
  const { sha256 } = await run("a", "read");
  assert.match(sha256, /^[a-f0-9]{64}$/);
  const edits = await Promise.all(["a","b"].map(target =>
    run(target, "edit", { target, replacement: target.toUpperCase() })));
  assert.ok(edits.every(e => e.ok));
  assert.equal((await run("a", "write", { content: "stale", expectedSha256: sha256 })).conflict, true);
  assert.equal((await run("a", "write", { content: "", expectedSha256: "missing" })).conflict, true);
  const now = await run("a", "read");
  assert.equal(now.content, "AB");
  const writes = await Promise.all(["x","y"].map(content =>
    run(content, "write", { content, expectedSha256: now.sha256 })));
  assert.equal(writes.filter(w => w.ok).length, 1);
  assert.equal(writes.filter(w => w.conflict).length, 1);
});

test("PC exec queues per share, rechecks permissions and identifies identical approvals", { timeout: 5000 }, async t => {
  const runs = new Map(["a","b","c"].map(sessionKey => [sessionKey, { sessionKey, owner: "123" }]));
  const pcApprovals = createPcApprovals({ getRun: key => runs.get(key), notify() {} });
  let locked = false;
  const { proxy, dir, scope, deviceId } = await setup(t, { pcApprovals,
    isSessionReadOnly: key => locked && key === "c" });
  const messages = [];
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const server = net.createServer(conn => conn.once("data", data => {
    messages.push(JSON.parse(data));
    if (messages.length === 1) first.resolve(conn);
    else if (messages.length === 2) second.resolve(conn);
    else conn.end('{"exitCode":0}\n');
  }));
  t.after(() => server.close());
  server.listen(path.join(dir, "powershell.sock"));
  await once(server, "listening");
  const exec = (key, i, signal) => proxy.executeTool(scope(key, i), "exec", { command: "pwd" }, signal);
  const a = exec("a", 0);
  const conn = await first.promise;
  t.after(() => conn.destroy());
  const c = exec("c", 0);
  const ac = new AbortController();
  const cancelled = exec("b", 0, ac.signal);
  const b = exec("b", 0);
  const other = exec("b", 1);
  const parallel = await second.promise;
  t.after(() => parallel.destroy());
  assert.deepEqual(messages.map(m => m.share), ["s_aaaaaaaa", "s_bbbbbbbb"]);
  const locate = requestId => pcApprovals.locate("123", { deviceId, command: "pwd", requestId });
  assert.equal(locate(messages[0].operationId).sessionKey, "a");
  assert.equal(locate(messages[1].operationId).sessionKey, "b");
  assert.equal(locate("0".repeat(16)).sessionKey, undefined);
  parallel.end('{"exitCode":0}\n');
  assert.equal((await other).ok, true);
  assert.equal(locate(messages[1].operationId).sessionKey, undefined);
  assert.equal(locate("0".repeat(32)).sessionKey, undefined);
  ac.abort();
  locked = true;
  conn.end('{"exitCode":0}\n');
  assert.ok((await a).ok && (await b).ok);
  assert.equal((await c).readOnlyBlocked, true);
  assert.equal((await cancelled).aborted, true);
  assert.equal(messages.length, 3);
});

test("PC stdio accepts independent calls while one is pending and propagates cancellation", { timeout: 5000 }, async t => {
  const pending = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const server = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const { args } = JSON.parse(data);
    if (args.path === "slow") {
      res.once("close", closed.resolve);
      pending.resolve();
    } else res.end(JSON.stringify({ ok: true, sha256: "abc", seen: args.expectedSha256 }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const child = spawn(process.execPath, [fileURLToPath(new URL("./amadeus-pc-mcp.mjs", import.meta.url))], {
    env: { AMADEUS_PC_API_URL: "http://127.0.0.1:" + server.address().port, AMADEUS_PC_TOKEN: "fixture", AMADEUS_PC_SCHEDULER: "1" },
  });
  t.after(() => { child.kill(); server.closeAllConnections(); server.close(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
  const call = (id, name, path) => send({ id, method: "tools/call", params: { name, arguments: { path } } });
  call(1, "read", "slow");
  await pending.promise;
  call(2, "read", "fast");
  assert.equal(JSON.parse((await lines.next()).value).id, 2);
  send({ method: "notifications/cancelled", params: { requestId: 1 } });
  await closed.promise;
  call(3, "write", "fast");
  const reply = JSON.parse((await lines.next()).value);
  assert.equal(reply.id, 3);
  assert.equal(JSON.parse(reply.result.content[0].text).seen, "abc");
});

test("PC concurrent opposite transfers reserve both paths and preserve binary data", { timeout: 5000 }, async t => {
  const { proxy, scope, dir } = await setup(t);
  const pcs = [0, 1].map(i => ({ ...scope("x", i), alias: "pc1." + (i + 1) }));
  const files = pcs.map(p => path.join(dir, "project", p.shareId, "data"));
  const contents = [Buffer.alloc(180000, 1), Buffer.alloc(180000, 2)];
  await Promise.all(files.map((file, i) => fs.writeFile(file, contents[i])));
  const results = await Promise.all(pcs.map((p, i) =>
    proxy.executeTool({ ...scope(String(i)), pcs, transferEnabled: true }, "transfer",
      { from: p.alias, to: pcs[1 - i].alias, paths: ["data"] })));
  assert.ok(results.every(r => r.ok && r.filesCopied === 1));
  const [left, right] = await Promise.all(files.map(file => fs.readFile(file)));
  assert.ok(left.equals(right) && contents.some(buf => buf.equals(left)));
});
