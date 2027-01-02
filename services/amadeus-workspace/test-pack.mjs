import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync, sign } from "node:crypto";
import { gzipSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { pack } from "./pack.mjs";
import { key, decode } from "./release.mjs";
import { WORKSPACE_VERSION } from "./workspace-version.mjs";
import "./test-fs.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const externalPki = process.env.AMADEUS_PKI || "";
const tempPki = externalPki ? "" : fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-ws-pack-"));
const dir = path.join(externalPki || tempPki, "fixtures");
fs.mkdirSync(dir, { recursive: true });

try {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const releaseSrc = fs.readFileSync(path.join(__dirname, "release.mjs"), "utf8");
  fs.writeFileSync(path.join(dir, "release.mjs"), releaseSrc.replace(key, pub));

  let samplePkg;
  for (let offset = 1; offset <= 4; offset++) {
    const version = WORKSPACE_VERSION + offset;
    const bytes = pack(
      version,
      "a".repeat(40),
      privateKey,
      offset === 2 ? { "amadeus-workspace/link.mjs": 'throw Error("failed trial")' } : {}
    );
    const decoded = decode(bytes, pub);
    assert.equal(decoded.layout, "workspace");
    assert.equal(decoded.format, 1);
    assert.equal(decoded.version, version);
    if (offset === 1) samplePkg = decoded;
    fs.writeFileSync(path.join(dir, String(version)), bytes);
  }

  // Reject wrong key, wrong layout, and invalid paths
  const { publicKey: otherPub } = generateKeyPairSync("ed25519");
  const otherPubB64 = otherPub.export({ type: "spki", format: "der" }).toString("base64");
  assert.throws(() => decode(fs.readFileSync(path.join(dir, String(WORKSPACE_VERSION + 1))), otherPubB64), /signature/);

  const badLayoutBlob = gzipSync(JSON.stringify({
    format: 1,
    layout: "unified",
    version: 2,
    commit: "b".repeat(40),
    files: samplePkg.files,
  }));
  const badLayoutSigned = Buffer.from(JSON.stringify({
    data: badLayoutBlob.toString("base64"),
    signature: sign(null, badLayoutBlob, privateKey).toString("base64"),
  }));
  assert.throws(() => decode(badLayoutSigned, pub), /unsupported workspace release/);

  // Extract ONLY packaged files into an isolated directory and verify imports + FS/projects contracts
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-ws-stage-"));
  const usersDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-ws-users-"));
  try {
    for (const [name, source] of Object.entries(samplePkg.files)) {
      const out = path.join(stage, name);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, source);
    }

    const linkMod = await import(pathToFileURL(path.join(stage, "amadeus-workspace/link.mjs")).href);
    const parsed = linkMod.parseInvitation("https://amadeus.example.com/#ws_" + "A".repeat(43));
    assert.equal(parsed.origin, "https://amadeus.example.com");
    assert.equal(parsed.token, "ws_" + "A".repeat(43));
    assert.throws(() => linkMod.parseInvitation("https://amadeus.example.com/#node_" + "A".repeat(43)));
    assert.throws(() => linkMod.parseInvitation("http://amadeus.example.com/#ws_" + "A".repeat(43)));
    assert.equal(linkMod.parseInvitation("http://192.168.1.10:24881/#ws_" + "B".repeat(43)).origin, "http://192.168.1.10:24881");

    const workerMod = await import(pathToFileURL(path.join(stage, "amadeus-workspace/worker.mjs")).href);
    const handler = workerMod.createWorkspaceHandler({ usersRoot: usersDir, isolated: false });

    // 1. projects: mkdir, list, delete
    const mk = await handler.dispatch("projects", { owner: "11111", action: "mkdir", name: "demo-app" });
    assert.equal(mk.ok, true);
    assert.equal(mk.created.relPath, "demo-app");

    const ls = await handler.dispatch("projects", { owner: "11111", action: "list" });
    assert.equal(ls.currentRel, ".");
    assert.equal(ls.dirs.length, 1);
    assert.equal(ls.dirs[0].name, "demo-app");
    await assert.rejects(() => handler.dispatch("projects", { owner: "11111", action: "delete", relPath: "." }));

    // 2. fs: status, write, read, edit, conflict, stat, search, chunks, readOnly, agentMode, symlink escape
    const st0 = await handler.dispatch("fs", { owner: "11111", project: "demo-app", op: "status" });
    assert.equal(st0.ok, true);
    assert.equal(st0.exists, true);

    const w1 = await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "write",
      path: "src/index.js",
      content: "const x = 1;\nconsole.log(x);\n",
      expectedSha256: "missing",
    });
    assert.equal(w1.ok, true);
    assert.equal(w1.existedBefore, false);
    assert.equal(w1.beforeContent, null);
    assert.match(w1.afterContent, /const x = 1/);

    const wConflict = await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "write",
      path: "src/index.js",
      content: "overwrite",
      expectedSha256: "missing",
    });
    assert.equal(wConflict.ok, false);
    assert.equal(wConflict.conflict, true);

    const r1 = await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "read",
      path: "src/index.js",
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.sha256, w1.sha256);
    assert.equal(r1.totalLines, 3);

    const e1 = await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "edit",
      path: "src/index.js",
      target: "const x = 1;",
      replacement: "const x = 42;",
      expectedSha256: r1.sha256,
    });
    assert.equal(e1.ok, true);
    assert.equal(e1.replacements, 1);
    assert.match(e1.beforeContent, /const x = 1/);
    assert.match(e1.afterContent, /const x = 42/);

    const srch = await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "search",
      query: "x = 42",
    });
    assert.equal(srch.ok, true);
    assert.equal(srch.matches.length, 1);
    assert.equal(srch.matches[0].path, "src/index.js");

    // Chunks roundtrip
    const bin = Buffer.from([0, 1, 2, 3, 254, 255]);
    const wc1 = await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "writeChunk",
      path: "bin/data.bin",
      data: bin.subarray(0, 3).toString("base64"),
      append: false,
    });
    assert.equal(wc1.ok, true);
    assert.equal(wc1.size, 3);
    const wc2 = await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "writeChunk",
      path: "bin/data.bin",
      data: bin.subarray(3).toString("base64"),
      append: true,
    });
    assert.equal(wc2.size, 6);
    const rc = await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "readChunk",
      path: "bin/data.bin",
      offset: 0,
      length: 16,
    });
    assert.equal(rc.ok, true);
    assert.equal(rc.eof, true);
    assert.deepEqual(Buffer.from(rc.data, "base64"), bin);

    // readOnly blocks mutations
    const roBlocked = await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "write",
      path: "ro.txt",
      content: "nope",
      readOnly: true,
    });
    assert.equal(roBlocked.ok, false);
    assert.equal(roBlocked.readOnlyBlocked, true);

    // agentMode blocks .env and .ssh
    await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "write",
      path: ".env",
      content: "SECRET=123\n",
      agentMode: false,
    });
    const envBlocked = await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "read",
      path: ".env",
      agentMode: true,
    });
    assert.equal(envBlocked.ok, false);
    assert.match(envBlocked.error, /sensitive/i);

    // Symlink escape blocked
    const outsideFile = path.join(usersDir, "outside-secret.txt");
    fs.writeFileSync(outsideFile, "TOP_SECRET");
    fs.symlinkSync(outsideFile, path.join(usersDir, "11111/projects/demo-app/escape-link.txt"));
    const symEscape = await handler.dispatch("fs", {
      owner: "11111",
      project: "demo-app",
      op: "read",
      path: "escape-link.txt",
    });
    assert.equal(symEscape.ok, false);
    assert.match(symEscape.error, /escapes/i);

    // Without bwrap, exec is strictly blocked
    const execNoBwrap = await handler.dispatch("exec", {
      owner: "11111",
      project: "demo-app",
      command: "echo hi",
    });
    assert.equal(execNoBwrap.ok, false);
    assert.match(execNoBwrap.stderr, /bubblewrap/i);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(usersDir, { recursive: true, force: true });
  }
} finally {
  if (tempPki) {
    fs.rmSync(tempPki, { recursive: true, force: true });
  }
}
