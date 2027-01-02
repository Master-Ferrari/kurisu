import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createPcWorkspaceProxy } from "./pc-workspace-proxy.mjs";

async function setup(t, rpc) {
  const mountsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pc-transfer-"));
  t.after(() => fs.rm(mountsRoot, { recursive: true, force: true }));
  const deviceId = "12345678-1234-1234-1234-123456789abc";
  const shares = ["s_aaaaaaaa", "s_bbbbbbbb"].map((id, i) => ({ id, localPath: "C:/project" + i }));
  const [pc, other] = shares.map(s => path.join(mountsRoot, deviceId, "project", s.id));
  for (const dir of [pc, other]) await fs.mkdir(dir, { recursive: true });
  const scope = {
    owner: "123", sessionKey: "transfer", transferEnabled: true,
    pcs: shares.map((s, i) => ({ alias: "pc1." + (i + 1), deviceId, shareId: s.id })),
    workspaces: [{ alias: "ws1", wsId: "ws1", relPath: "demo" }],
  };
  let rpcError;
  const proxy = createPcWorkspaceProxy({
    mountsRoot, pilot: async () => ({ devices: [{ id: deviceId, multiShare: true, shares }] }),
    workspaces: {
      resolve: () => ({ name: "test" }),
      async callFs(owner, id, args) {
        try {
          assert.equal(args.project, "demo");
          assert.equal(args.agentMode, true);
          assert.equal(typeof args.readOnly, "boolean");
          return await rpc(args);
        } catch (err) {
          // executeTool converts thrown assertions into ordinary tool errors.
          rpcError ??= err;
          throw err;
        }
      },
    },
  });
  async function run(tool, args) {
    const result = await proxy.executeTool(scope, tool, args);
    if (rpcError) throw rpcError;
    return result;
  }
  return { pc, other, list: args => run("list", { pc: "ws1", ...args }),
    copy: (paths, options) => run("transfer", { from: "ws1", to: "pc1.1", paths, ...options }) };
}

test("PC pages preserve order, reject changed membership and validate offsets", async t => {
  const { pc, list } = await setup(t);
  for (const name of ["b", "a"]) await fs.writeFile(path.join(pc, name), "x");
  await fs.mkdir(path.join(pc, "z"));
  const page = options => list({ pc: "pc1.1", limit: 2, ...options });
  const first = await page({});
  assert.deepEqual(first.entries.map(e => e.name), ["z", "a"]);
  const next = { offset: first.nextOffset, revision: first.revision };
  const last = await page(next);
  assert.deepEqual(last.entries.map(e => e.name), ["b"]);
  assert.equal(last.nextOffset, null);
  await fs.writeFile(path.join(pc, "c"), "");
  assert.equal((await page(next)).ok, false);
  assert.equal((await page({ offset: -1 })).ok, false);
  assert.equal((await page({ limit: 501 })).ok, false);
});

test("Workspace transfer rejects inconsistent pages before writing anything", async t => {
  const names = Array.from({ length: 501 }, (_, i) => "f" + i);
  const read = source({ pack: names, ...Object.fromEntries(names.map(name => ["pack/" + name, Buffer.alloc(0)])) });
  let bad;
  const { pc, copy } = await setup(t, args => {
    const res = read(args);
    return args.op === "list" && args.offset ? { ...res, ...bad } : res;
  });
  for (bad of [{ revision: "changed" }, { offset: 0 }, { nextOffset: 500 }, { total: 500 }, { entries: [] }]) {
    check(await copy(["pack"]), false, 0, 0);
    assert.deepEqual(await fs.readdir(pc), []);
  }
});

test("Legacy workspace with a complete listing can still serve short pages", async t => {
  const entries = ["a", "b"].map(name => ({ name, type: "file", size: 0 }));
  const { list } = await setup(t, () => ({ ok: true, entries, truncated: false }));
  const first = await list({ limit: 1 });
  const last = await list({ limit: 1, offset: first.nextOffset, revision: first.revision });
  assert.deepEqual(last.entries, entries.slice(1));
  assert.equal(last.truncated, false);
});

function check(result, ok, files, bytes) {
  assert.equal(result.ok, ok, result.error);
  assert.equal(result.filesCopied, files, result.error);
  assert.equal(result.totalBytes, bytes, result.error);
}

// Workspace fixture: directories contain child names, files contain bytes.
function source(tree) {
  const info = value => Array.isArray(value) ? { type: "dir", size: 0 } : { type: "file", size: value.length };
  return ({ op, path: p, offset = 0, limit = 500, revision, length }) => {
    const value = tree[p];
    if (op === "status") return { ok: true, connected: true, stagedWrites: true };
    if (op === "stat") return { ok: true, exists: true, ...info(value), mtimeMs: 1 };
    if (op === "list") {
      assert.ok(Number.isInteger(limit) && limit >= 1 && limit <= 500);
      const snapshot = "rev-" + p;
      if (offset) assert.equal(revision, snapshot);
      const entries = value.slice(offset, offset + limit).map(name =>
        ({ name, ...info(tree[p + "/" + name]), mtimeMs: 1 }));
      const next = offset + entries.length;
      const truncated = next < value.length;
      return { ok: true, path: p, entries, offset, total: value.length, truncated,
        nextOffset: truncated ? next : null, revision: snapshot, blockedCount: 0 };
    }
    assert.equal(op, "readChunk");
    const chunk = value.subarray(offset, offset + length);
    return { ok: true, size: value.length, mtimeMs: 1, data: chunk.toString("base64"),
      eof: offset + chunk.length === value.length };
  };
}

test("PC list forwards workspace page parameters and transfer copies the entire snapshot", async t => {
  const names = Array.from({ length: 700 }, (_, i) => "f" + String(i).padStart(3, "0"));
  const tree = { pack: ["nested", ...names], "pack/nested": ["empty", "zero"],
    "pack/nested/empty": [], "pack/nested/zero": Buffer.alloc(0) };
  for (const name of names) tree["pack/" + name] = Buffer.from(name);
  const read = source(tree);
  let transferring = false;
  const { pc, list, copy } = await setup(t, args => {
    if (transferring && args.op === "list") assert.equal(args.transfer, true);
    return read(args);
  });
  const first = await list({ path: "pack", limit: 2 });
  assert.equal(first.total, 701);
  assert.equal(first.nextOffset, 2);
  const last = await list({ path: "pack", offset: 700, limit: 2, revision: first.revision });
  assert.deepEqual(last.entries.map(e => e.name), ["f699"]);
  assert.equal(last.nextOffset, null);

  transferring = true;
  check(await copy(["pack"]), true, 701, 2800);
  const out = path.join(pc, "pack");
  assert.deepEqual((await fs.readdir(out)).sort(), [...names, "nested"]);
  assert.equal(await fs.readFile(path.join(out, "f699"), "utf8"), "f699");
  assert.deepEqual(await fs.readdir(path.join(out, "nested/empty")), []);
  assert.equal((await fs.stat(path.join(out, "nested/zero"))).size, 0);
});

test("PC transfer reports a truncated legacy workspace listing without a continuation", async t => {
  const read = source({ pack: ["one"], "pack/one": Buffer.from("1") });
  let listed = false;
  const { pc, copy } = await setup(t, args => {
    if (args.op === "status") return { ok: true, connected: true };
    if (args.op === "list") {
      assert.equal(listed, false);
      listed = true;
      return { ok: true, path: "pack", entries: read(args).entries, truncated: true };
    }
    return read(args);
  });
  const result = await copy(["pack"]);
  assert.ok(listed);
  assert.match(result.error, /\S/);
  const copied = await fs.readFile(path.join(pc, "pack/one"), "utf8").catch(err => {
    if (err.code !== "ENOENT") throw err;
    return "";
  });
  check(result, false, copied ? 1 : 0, copied.length);
});

for (const hidden of ["symlink", "blocked"]) {
  test("Workspace transfer reports an incomplete folder: " + hidden, async t => {
    const read = source({ pack: [] });
    const { copy } = await setup(t, args => {
      assert.notEqual(args.path, "pack/link");
      const page = read(args);
      if (args.op !== "list") return page;
      if (hidden === "blocked") return { ...page, blockedCount: 1 };
      return { ...page, total: 1, entries: [{ name: "link", type: "symlink", size: 0 }] };
    });
    check(await copy(["pack"]), false, 0, 0);
  });
}

test("Workspace transfer caps empty files at 2000 and reports the actual count", async t => {
  const tree = { pack: Array.from({ length: 2001 }, (_, i) => "f" + i) };
  for (const name of tree.pack) tree["pack/" + name] = Buffer.alloc(0);
  const { pc, copy } = await setup(t, source(tree));
  const result = await copy(["pack"]);
  const files = await fs.readdir(path.join(pc, "pack")).catch(err => {
    if (err.code !== "ENOENT") throw err;
    return [];
  });
  assert.ok(files.length <= 2000);
  check(result, false, files.length, 0);
});

test("PC transfer counts only completed files on overwrite=false", async t => {
  const { pc, other, copy } = await setup(t);
  await fs.writeFile(path.join(pc, "first"), "abc");
  await fs.writeFile(path.join(pc, "second"), "new");
  await fs.writeFile(path.join(other, "second"), "old");
  check(await copy(["first", "second"], { from: "pc1.1", to: "pc1.2", overwrite: false }), false, 1, 3);
  assert.equal(await fs.readFile(path.join(other, "first"), "utf8"), "abc");
  assert.equal(await fs.readFile(path.join(other, "second"), "utf8"), "old");
});

test("PC transfer rejects files over 200 MiB and directories deeper than 24", async t => {
  const { pc, other, copy } = await setup(t);
  const local = { from: "pc1.1", to: "pc1.2" };
  const huge = path.join(pc, "huge");
  await fs.writeFile(huge, "");
  await fs.truncate(huge, 200 * 1024 * 1024 + 1);
  check(await copy(["huge"], local), false, 0, 0);
  assert.deepEqual(await fs.readdir(other), []);
  const deep = "pack/" + "d/".repeat(25);
  await fs.mkdir(path.join(pc, deep), { recursive: true });
  await fs.writeFile(path.join(pc, deep, "file"), "x");
  check(await copy(["pack"], local), false, 0, 0);
  await assert.rejects(fs.stat(path.join(other, deep, "file")), { code: "ENOENT" });
});

for (const failure of ["EIO", "early EOF"]) {
  test("Workspace to PC preserves the previous file on " + failure, async t => {
    const read = source({ first: Buffer.from("abc"), second: Buffer.alloc(2 * 1024 * 1024 + 1, 255) });
    let injected = false;
    const { pc, copy } = await setup(t, args => {
      if (args.op === "readChunk" && args.path === "second" && args.offset > 0) {
        injected = true;
        return failure === "EIO" ? { ok: false, error: failure } : { ...read(args), data: "", eof: true };
      }
      return read(args);
    });
    await fs.writeFile(path.join(pc, "second"), "old");
    check(await copy(["first", "second"]), false, 1, 3);
    assert.ok(injected);
    assert.equal(await fs.readFile(path.join(pc, "second"), "utf8"), "old");
    assert.deepEqual((await fs.readdir(pc)).sort(), ["first", "second"]);
  });
}

for (const mode of ["success", "ENOSPC", "wrong staged size"]) {
  test("PC to workspace staged overwrite: " + mode, async t => {
    const data = Buffer.alloc(1024 * 1024 + 1, 255);
    data[0] = 0;
    const old = Buffer.from("old");
    let current = old, staged = Buffer.alloc(0), id, aborted = false;
    const { pc, copy } = await setup(t, args => {
      if (args.op === "status") return { ok: true, connected: true, stagedWrites: true };
      if (args.op === "stat") return { ok: true, exists: true, type: args.path === "." ? "dir" : "file",
        size: args.path === "." ? 0 : current.length };
      assert.equal(args.path, "target");
      assert.equal(args.readOnly, false);
      assert.match(args.transferId, /^[0-9a-f]{32}$/i);
      id ??= args.transferId;
      assert.equal(args.transferId, id);
      if (args.op === "abortFile") {
        aborted = true;
        return { ok: true };
      }
      if (args.op === "stageChunk") {
        assert.equal(args.offset, staged.length);
        staged = Buffer.concat([staged, Buffer.from(args.data, "base64")]);
        return { ok: true, size: staged.length + Number(mode === "wrong staged size") };
      }
      assert.equal(args.op, "commitFile");
      assert.equal(args.overwrite, true);
      assert.equal(args.size, staged.length);
      if (mode === "ENOSPC") return { ok: false, error: "ENOSPC" };
      current = staged;
      return { ok: true, size: current.length };
    });
    await fs.writeFile(path.join(pc, "input"), data);
    const result = await copy(["input"], { from: "pc1.1", to: "ws1", destPath: "target" });
    const success = mode === "success";
    check(result, success, success ? 1 : 0, success ? data.length : 0);
    assert.ok(staged.length > 0);
    if (mode === "ENOSPC") assert.match(result.error, /ENOSPC/);
    assert.equal(aborted, !success);
    assert.ok(current.equals(success ? data : old));
  });
}
