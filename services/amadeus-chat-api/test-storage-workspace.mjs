import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { handleStorageAndMediaRoutes } from "./routes/storage.mjs";

async function request(ws, route, body, owner = "alice") {
  const urlObj = new URL("/app/api/" + route, "http://localhost");
  const binary = Buffer.isBuffer(body) || body instanceof Readable;
  const req = body instanceof Readable ? body : Readable.from(
    body === undefined ? [] : [binary ? body : Buffer.from(JSON.stringify(body))],
  );
  req.method = body === undefined ? "GET" : "POST";
  req.headers = { "content-type": binary ? "application/octet-stream" : "application/json" };
  const res = {
    chunks: [], destroyed: false, ended: false,
    writeHead(status, headers) { Object.assign(this, { status, headers }); },
    write(buf) { this.chunks.push(buf); return true; },
    end(data) { this.ended = true; if (data) this.body = JSON.parse(data); },
    destroy() { this.destroyed = true; },
  };
  const handled = await handleStorageAndMediaRoutes({
    req, res, owner, pathname: urlObj.pathname, urlObj, workspaces: ws,
  });
  assert.equal(handled, true);
  return res;
}

const init = (ws, totalSize) => request(ws, "storage/upload/init", {
  wsId: "ws1", filename: "doc.txt", targetDir: "docs", totalSize,
});
const chunk = (ws, id, buf) => request(ws, "storage/upload/chunk?uploadId=" + id, buf);
const finish = (ws, uploadId, owner) => request(ws, "storage/upload/finish", { uploadId }, owner);

function workspace(overrides = {}) {
  return {
    calls: [],
    file: Buffer.from("old"),
    staged: Buffer.alloc(0),
    resolve() {},
    lookup: () => ({ label: "test" }),
    inspect: () => ({ label: "test" }),
    async callFs(owner, wsId, args) {
      this.calls.push(args);
      assert.equal(owner, "alice");
      assert.equal(wsId, "ws1");
      assert.equal(args.project, ".");
      assert.equal(args.agentMode, false);
      const { op, offset, data } = args;
      assert.equal(args.readOnly, ["status", "stat", "list", "readChunk"].includes(op));
      if (overrides[op]) return overrides[op](args);
      switch (op) {
        case "status": return { ok: true, stagedWrites: true };
        case "stat": return { ok: true, exists: true, type: "file", size: this.file.length };
        case "stageChunk":
          assert.equal(offset, this.staged.length);
          this.staged = Buffer.concat([this.staged, Buffer.from(data, "base64")]);
          return { ok: true, size: this.staged.length };
        case "commitFile":
          assert.equal(args.size, this.staged.length);
          this.file = this.staged;
          this.staged = Buffer.alloc(0);
          return { ok: true, size: this.file.length };
        case "abortFile":
          this.staged = Buffer.alloc(0);
          return { ok: true };
        default: assert.fail("unexpected op " + op);
      }
    },
  };
}

test("workspace upload publishes only on finish, including browser base64 retry and empty files", async () => {
  const ws = workspace();
  const data = Buffer.alloc(512 * 1024 + 1, 42);
  const id = (await init(ws, data.length + 1)).body.uploadId;
  assert.equal((await chunk(ws, id, data)).body.receivedBytes, data.length);
  assert.equal((await chunk(ws, id, Buffer.alloc(0))).body.receivedBytes, data.length);
  const retry = await request(ws, "storage/upload/chunk?encoding=base64&uploadId=" + id, { dataBase64: "YQ==" });
  assert.equal(retry.body.receivedBytes, data.length + 1);
  assert.equal((await finish(ws, id, "bob")).status, 404);
  assert.equal(ws.file.toString(), "old");
  const result = await finish(ws, id);
  assert.equal(result.status, 200);
  assert.equal(result.body.file.relPath, "docs/doc.txt");
  assert.equal(result.body.file.size, data.length + 1);
  assert.deepEqual(ws.file, Buffer.concat([data, Buffer.from("a")]));
  const commit = ws.calls.at(-1);
  assert.equal(commit.op, "commitFile");
  assert.equal(commit.overwrite, true);
  assert.match(commit.transferId, /^[a-f0-9]{32}$/);
  for (const call of ws.calls.filter(c => c.op === "stageChunk" || c.op === "commitFile")) {
    assert.equal(call.transferId, commit.transferId);
    assert.equal(call.path, "docs/doc.txt");
  }
  assert.equal((await finish(ws, id)).status, 404);

  const empty = (await init(ws, 0)).body.uploadId;
  assert.equal((await finish(ws, empty)).body.file.size, 0);
  assert.equal(ws.file.length, 0);
});

test("workspace upload rejects invalid sizes and refuses to commit partial or oversized data", async () => {
  const ws = workspace();
  for (const size of [undefined, null, -1, 1.5, "abc", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal((await init(ws, size)).status, 400);
  }
  assert.equal(ws.calls.length, 0);
  const id = (await init(ws, 2)).body.uploadId;
  assert.equal((await chunk(ws, id, Buffer.from("a"))).status, 200);
  assert.equal((await finish(ws, id)).status, 400);
  assert.equal(ws.calls.at(-1).op, "abortFile");
  const empty = (await init(ws, 0)).body.uploadId;
  assert.equal((await chunk(ws, empty, Buffer.from("a"))).status, 400);
  assert.equal((await finish(ws, empty)).status, 404);
  assert.equal(ws.file.toString(), "old");
  assert.ok(!ws.calls.some(c => ["delete", "commitFile", "writeChunk"].includes(c.op)));
});

test("workspace upload aborts on broken requests, malformed chunks or failed write acknowledgements", async () => {
  for (const failure of ["disconnect", "base64", "ENOSPC", "short", "missing", "commit", "commitSize"]) {
    const overrides = {};
    const ws = workspace(overrides);
    const id = (await init(ws, 2)).body.uploadId;
    assert.equal((await chunk(ws, id, Buffer.from("a"))).status, 200);
    if (failure === "ENOSPC") overrides.stageChunk = () => { throw new Error("ENOSPC"); };
    if (failure === "short") overrides.stageChunk = () => ({ ok: true, size: 1 });
    if (failure === "missing") overrides.stageChunk = () => null;
    if (failure === "commit") overrides.commitFile = () => ({ ok: false, error: "ENOSPC" });
    if (failure === "commitSize") overrides.commitFile = () => ({ ok: true, size: 1 });
    let res;
    if (failure === "disconnect") {
      const stream = Readable.from((async function* () {
        yield Buffer.from("b");
        throw new Error("connection reset");
      })());
      res = await chunk(ws, id, stream);
    } else if (failure === "base64") {
      res = await request(ws, "storage/upload/chunk?encoding=base64&uploadId=" + id, { dataBase64: "Yg===" });
    } else {
      res = await chunk(ws, id, Buffer.from("b"));
      if (failure.startsWith("commit")) {
        assert.equal(res.status, 200);
        res = await finish(ws, id);
      }
    }
    assert.ok(res.status >= 400, failure);
    assert.equal(ws.calls.at(-1).op, "abortFile", failure);
    assert.equal(ws.staged.length, 0, failure);
    assert.equal(ws.file.toString(), "old", failure);
    assert.equal((await finish(ws, id)).status, 404);
  }
});

test("workspace upload serializes chunk and finish while a request is being read", async () => {
  const ws = workspace();
  const id = (await init(ws, 1)).body.uploadId;
  const stream = new Readable({ read() {} });
  const writing = chunk(ws, id, stream);
  assert.equal((await finish(ws, id)).status, 409);
  assert.equal((await chunk(ws, id, Buffer.from("x"))).status, 409);
  stream.push(Buffer.from("a"));
  stream.push(null);
  assert.equal((await writing).status, 200);
  assert.equal((await finish(ws, id)).status, 200);
  assert.equal(ws.file.toString(), "a");
});

test("legacy workspace cannot overwrite an existing file", async () => {
  const ws = workspace({ status: () => ({ ok: true }) });
  const id = (await init(ws, 1)).body.uploadId;
  assert.equal((await chunk(ws, id, Buffer.from("x"))).status, 409);
  assert.ok(!ws.calls.some(c => ["delete", "writeChunk"].includes(c.op)));
  assert.equal(ws.file.toString(), "old");
});

const download = "storage/download?wsId=ws1&path=docs/doc.txt";

test("workspace download checks the last byte before completing the stream", async () => {
  const ws = workspace({
    readChunk: ({ offset }) => ({
      ok: true, size: 3, data: ws.file.subarray(offset, offset + 1).toString("base64"), eof: offset === 2,
    }),
  });
  const result = await request(ws, download);
  assert.equal(result.headers["Content-Length"], "3");
  assert.equal(Buffer.concat(result.chunks).toString(), "old");
  assert.equal(result.ended, true);
  assert.equal(result.destroyed, false);

  const invalid = workspace({ stat: () => ({ ok: true, exists: true, type: "file", size: -1 }) });
  assert.equal((await request(invalid, download)).status, 502);
  for (const bad of [
    { data: "", eof: false }, { data: "bA==", eof: true }, { size: 2 }, { data: "bGQ=!" },
    { data: "bGQ=", eof: false }, { data: "b2xk" }, { ok: false },
  ]) {
    const broken = workspace({
      readChunk: ({ offset }) => offset === 0
        ? { ok: true, size: 3, data: "bw==", eof: false }
        : { ok: true, size: 3, data: "bGQ=", eof: true, ...bad },
    });
    const response = await request(broken, download);
    assert.equal(response.destroyed, true);
    assert.equal(response.ended, false);
    assert.equal(Buffer.concat(response.chunks).toString(), "o");
  }
  const short = workspace({ readChunk: () => ({ ok: true, size: 3, data: "bw==", eof: true }) });
  assert.equal((await request(short, "artifact-text?wsId=ws1&path=doc.txt")).status, 502);
});

test("workspace storage list combines pages for old clients and forwards explicit page metadata", async () => {
  const entries = Array.from({ length: 501 }, (_, i) => ({ type: "file", name: i + ".txt", size: i }));
  const ws = workspace({
    list: ({ offset, limit }) => {
      const truncated = offset + limit < entries.length;
      return {
        ok: true, path: "docs", offset, total: entries.length, revision: "rev1",
        entries: entries.slice(offset, offset + limit), truncated,
        nextOffset: truncated ? offset + limit : null,
      };
    },
  });
  const route = "storage/list?root=ws:ws1&path=docs";
  const all = await request(ws, route);
  assert.equal(all.body.files.length, 501);
  assert.equal(all.body.files[500].relPath, "docs/500.txt");
  assert.equal(all.body.truncated, false);
  assert.equal(ws.calls.length, 2);
  assert.equal(ws.calls[1].revision, "rev1");
  const page = await request(ws, route + "&offset=1&limit=2&revision=rev1");
  assert.deepEqual(page.body.entries, entries.slice(1, 3));
  assert.equal(page.body.offset, 1);
  assert.equal(page.body.nextOffset, 3);
  assert.equal(page.body.total, 501);
  assert.equal(page.body.revision, "rev1");
  assert.equal(page.body.truncated, true);
  assert.equal(ws.calls.length, 3);
  assert.equal((await request(ws, route + "&offset=1&revision=old")).status, 409);
  for (const bad of ["offset=-1", "offset=", "limit=0", "limit=501", "limit=1.5", "revision="]) {
    assert.equal((await request(ws, route + "&" + bad)).status, 400);
  }
  const legacy = workspace({ list: () => ({ ok: true, entries: [], truncated: true }) });
  assert.ok((await request(legacy, route)).status >= 400);
});
