import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createWorkspaceHandler } from "./worker.mjs";

const usersRoot = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-ws-fs-"));
const worker = createWorkspaceHandler({ usersRoot });
const owner = "12345";
const project = "demo";
const root = path.join(usersRoot, owner, "projects", project);
const file = (name) => path.join(root, name);
const call = (op, args = {}) => worker.dispatch("fs", {
  owner, project, op, readOnly: false, agentMode: true, ...args,
});
const list = (args = {}) => call("list", { readOnly: true, transfer: true, ...args });
const b64 = (s) => Buffer.from(s).toString("base64");
const target = { path: "out/data", transferId: "ab".repeat(16) };
const stage = (offset, data, args = {}) => call("stageChunk", { ...target, offset, data: b64(data), ...args });
const commit = (size, overwrite, args = {}) => call("commitFile", { ...target, size, overwrite, ...args });
const abort = (args = {}) => call("abortFile", { ...target, ...args });
const assertSize = (result, size) => assert.deepEqual(result, { ok: true, size });

async function testList() {
  fs.mkdirSync(file("many"));
  fs.mkdirSync(file("many/z"));
  for (let i = 0; i < 502; i++) {
    fs.writeFileSync(file("many/f" + String(i).padStart(3, "0")), "x");
  }
  const first = await call("list", { path: "many" });
  assert.equal(first.offset, 0);
  assert.equal(first.total, 503);
  assert.equal(first.entries.length, 500);
  assert.equal(first.entries[0].name, "z");
  assert.equal(first.entries[1].name, "f000");
  assert.equal(first.truncated, true);
  assert.equal(first.nextOffset, 500);
  assert.ok(typeof first.revision === "string" && first.revision.length);
  const tail = { path: "many", offset: first.nextOffset, revision: first.revision };
  const last = await call("list", tail);
  assert.equal(last.offset, 500);
  assert.equal(last.revision, first.revision);
  assert.deepEqual(last.entries.map((e) => e.name), ["f499", "f500", "f501"]);
  assert.equal(last.nextOffset, null);
  assert.equal(last.truncated, false);

  const page = await list({ path: "many", limit: 2 });
  assert.equal(page.nextOffset, 2);
  const next = { path: "many", limit: 1, offset: 2, revision: page.revision };
  assert.equal((await list(next)).entries[0].name, "f001");
  fs.renameSync(file("many/f501"), file("many/new"));
  assert.equal((await list(next)).ok, false);
  assert.equal((await call("list", tail)).ok, false);
  for (const args of [
    { limit: 0 }, { limit: 501 }, { limit: 1.5 }, { offset: -1 }, { offset: "1" },
    { offset: 1.5 }, { revision: " " }, { revision: 3 },
  ]) assert.equal((await list(args)).ok, false);

  fs.mkdirSync(file("links"));
  fs.mkdirSync(file("links/.ssh"));
  fs.writeFileSync(file("links/.env"), "");
  fs.writeFileSync(file("links/data"), "hello");
  fs.symlinkSync("../many", file("links/inside"));
  fs.symlinkSync("missing", file("links/broken"));
  fs.symlinkSync(usersRoot, file("links/outside"));
  const browser = await call("list", { path: "links" });
  assert.deepEqual(browser.entries.map((e) => [e.name, e.type]), [["inside", "dir"], ["data", "file"]]);
  const transfer = await list({ path: "links" });
  assert.equal(transfer.blockedCount, 2);
  assert.equal(transfer.total, 4);
  assert.deepEqual(transfer.entries.map((e) => [e.name, e.type, e.size]), [
    ["broken", "symlink", 0], ["data", "file", 5], ["inside", "symlink", 0], ["outside", "symlink", 0],
  ]);
  assert.equal((await list({ path: "links/inside" })).ok, false);
  assert.equal((await list({ path: "links/.ssh" })).ok, false);

  // Make a single metadata read fail even when the tests run as root.
  const lstat = fsp.lstat;
  try {
    fsp.lstat = async (name, ...rest) => {
      if (path.basename(name) === "data") throw new Error("test lstat error");
      return lstat(name, ...rest);
    };
    assert.equal((await list({ path: "links", limit: 1 })).ok, true);
    assert.match((await list({ path: "links" })).error, /test lstat error/);
  } finally {
    fsp.lstat = lstat;
  }
}

async function testStaging() {
  for (const op of ["stageChunk", "commitFile", "abortFile"]) {
    assert.equal((await call(op, { ...target, readOnly: true })).readOnlyBlocked, true);
    assert.equal((await call(op, { ...target, path: ".env" })).ok, false);
    for (const field of ["project", "agentMode", "readOnly"]) {
      assert.equal((await call(op, { ...target, [field]: undefined })).ok, false);
    }
  }
  for (const args of [
    { transferId: "x".repeat(32) }, { transferId: "a".repeat(31) }, { data: "??" }, { offset: 1 },
    { offset: undefined }, { path: "../other" }, { path: "links/inside/x" }, { path: "links/broken" },
    { path: "links/outside/x" }, { project: "demo/links/inside" }, { path: ".ssh/key" },
  ]) assert.equal((await stage(0, "x", args)).ok, false);

  const dest = file(target.path);
  const read = () => fs.readFileSync(dest, "utf8");
  const names = () => fs.readdirSync(file("out"));
  fs.mkdirSync(file("out"));
  fs.writeFileSync(dest, "old");
  assertSize(await stage(0, "abc"), 3);
  assert.equal(worker.isBusy(), true);
  assert.equal(read(), "old");
  assert.deepEqual((await list({ path: "out" })).entries.map((e) => e.name), ["data"]);
  for (const off of [0, 2, 4]) assert.equal((await stage(off, "bad")).ok, false);
  assert.equal((await stage(3, "bad", { path: "out/other" })).ok, false);
  assert.equal((await abort({ project: "other" })).ok, false);
  assert.equal((await abort({ agentMode: false })).ok, false);
  await abort({ owner: "99999" });
  assertSize(await stage(3, "def"), 6);
  assert.equal((await commit(3, true)).ok, false);
  assert.equal((await commit(6, undefined)).ok, false);
  assert.equal((await commit(6, false)).ok, false);
  assert.equal(read(), "old");
  assertSize(await commit(6, true), 6);
  assert.equal(worker.isBusy(), false);
  assert.equal(read(), "abcdef");
  assert.deepEqual(names(), ["data"]);
  assert.equal((await abort()).ok, true);
  assert.equal(read(), "abcdef");

  assertSize(await stage(0, "new"), 3);
  assert.equal((await abort()).ok, true);
  assert.deepEqual(names(), ["data"]);
  assert.equal(read(), "abcdef");
  fs.unlinkSync(dest);
  assertSize(await stage(0, ""), 0);
  assertSize(await commit(0, false), 0);
  assert.equal(read(), "");

  fs.unlinkSync(dest);
  const second = { transferId: "cd".repeat(16) };
  assertSize(await stage(0, "A"), 1);
  assertSize(await stage(0, "B", second), 1);
  const results = await Promise.all([commit(1, false), commit(1, false, second)]);
  assert.equal(results.filter((r) => r.ok).length, 1);
  await abort();
  await abort(second);
  assert.equal(read(), results[0].ok ? "A" : "B");
  assert.deepEqual(names(), ["data"]);

  assertSize(await stage(0, "abc"), 3);
  fs.unlinkSync(dest);
  fs.symlinkSync("../links/data", dest);
  assert.equal((await commit(3, true)).ok, false);
  assert.equal(read(), "hello");
  await abort();
  fs.unlinkSync(dest);

  assertSize(await stage(0, "abc"), 3);
  const temp = file("out/" + names()[0]);
  fs.unlinkSync(temp);
  fs.writeFileSync(temp, "foreign");
  assert.equal((await stage(3, "def")).ok, false);
  assert.equal((await commit(3, true)).ok, false);
  await abort();
  assert.equal(fs.readFileSync(temp, "utf8"), "foreign");
  assert.equal(fs.existsSync(dest), false);
  fs.unlinkSync(temp);

  // Linux workspace workers pin directories through /proc/self/fd.
  if (process.platform !== "linux") return;
  assertSize(await stage(0, "abc"), 3);
  fs.renameSync(file("out"), file("moved"));
  fs.symlinkSync("links", file("out"));
  assert.equal((await commit(3, true)).ok, false);
  await abort();
  assert.equal(read(), "hello");
  assert.deepEqual(fs.readdirSync(file("moved")), []);
  fs.unlinkSync(file("out"));
  fs.renameSync(file("moved"), file("out"));
}

async function testShortWrites() {
  const open = fsp.open;
  let max = 2;
  try {
    fsp.open = async (...args) => {
      const handle = await open(...args);
      const write = handle.write.bind(handle);
      handle.write = (buf, off, length) => write(buf, off, Math.min(length, max));
      return handle;
    };
    const legacy = { path: "legacy", data: b64("abcde") };
    assertSize(await call("writeChunk", legacy), 5);
    assertSize(await call("writeChunk", { ...legacy, append: true }), 10);
    assert.equal(fs.readFileSync(file("legacy"), "utf8"), "abcdeabcde");
    assertSize(await stage(0, "abcde"), 5);
    assertSize(await commit(5, false), 5);
    max = 0;
    assert.equal((await call("writeChunk", { ...legacy, append: true })).ok, false);
    assert.equal((await stage(0, "x")).ok, false);
    assert.equal(fs.readFileSync(file(target.path), "utf8"), "abcde");
    assert.deepEqual(fs.readdirSync(file("out")), ["data"]);
  } finally {
    fsp.open = open;
  }
}

try {
  assert.equal((await call("status")).stagedWrites, true);
  await testList();
  await testStaging();
  await testShortWrites();
  assert.equal(worker.isBusy(), false);
} finally {
  worker.abortAllActivity();
  fs.rmSync(usersRoot, { recursive: true, force: true });
}
