import assert from "node:assert/strict";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  amadeusExec,
  amadeusList,
  amadeusRead,
  amadeusSearch,
  amadeusSendInstaller,
  amadeusStatus,
  amadeusWrite,
  resolveOwnerFromSessionKey,
  resolveTelegramTargetFromSessionKey,
  safeResolvePath,
} from "./core.mjs";

const DEV_ID = "11111111-2222-3333-4444-555555555555";
const SESSION_KEY = "agent:main:telegram:direct:332387588:thread:332387588:999";

test("resolveOwnerFromSessionKey parses telegram and amadeus direct keys only", () => {
  assert.equal(resolveOwnerFromSessionKey("agent:main:telegram:direct:332387588"), "332387588");
  assert.equal(resolveOwnerFromSessionKey(SESSION_KEY), "332387588");
  assert.equal(resolveOwnerFromSessionKey("agent:admin:amadeus:direct:364441410:proj1"), "364441410");
  assert.equal(resolveOwnerFromSessionKey("agent:main:telegram:group:-100123"), null);
  assert.equal(resolveOwnerFromSessionKey("agent:main:cron:abc"), null);
  assert.equal(resolveOwnerFromSessionKey(""), null);
  assert.equal(resolveOwnerFromSessionKey(null), null);
});

test("amadeusSendInstaller sends inline buttons to exact DM chat and topic", async () => {
  assert.deepEqual(resolveTelegramTargetFromSessionKey(SESSION_KEY), {
    owner: "332387588",
    chatId: "332387588",
    threadId: 999,
  });
  assert.equal(resolveTelegramTargetFromSessionKey("agent:main:telegram:group:-100123"), null);

  let captured = null;
  const mockFetch = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 42 } }),
    };
  };
  const res = await amadeusSendInstaller(SESSION_KEY, "123:FAKE", { fetch: mockFetch });
  assert.equal(res.ok, true);
  assert.equal(res.messageId, 42);
  assert.equal(captured.body.chat_id, "332387588");
  assert.equal(captured.body.message_thread_id, 999);
  assert.equal(captured.body.reply_markup.inline_keyboard[0][0].callback_data, "amadeus:mac");
  assert.equal(captured.body.reply_markup.inline_keyboard[0][1].callback_data, "amadeus:win");
  assert.equal(captured.body.reply_markup.inline_keyboard[1][0].callback_data, "amadeus:android");
});

test("safeResolvePath blocks traversal, absolute paths, and symlink escapes", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-sec-"));
  const root = path.join(tmp, "project");
  const outside = path.join(tmp, "secret.txt");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(outside, "top-secret");
  await fs.symlink(outside, path.join(root, "escape-link"));
  const rootReal = await fs.realpath(root);

  try {
    await assert.rejects(() => safeResolvePath(rootReal, "../secret.txt"), /escapes/);
    await assert.rejects(() => safeResolvePath(rootReal, "/etc/passwd"), /Absolute/);
    await assert.rejects(() => safeResolvePath(rootReal, "C:\\Windows\\win.ini"), /Absolute/);
    await assert.rejects(() => safeResolvePath(rootReal, "escape-link"), /Symlink target escapes/);
    const okNew = await safeResolvePath(rootReal, "src/newfile.txt", { allowMissing: true });
    assert.equal(okNew, path.join(rootReal, "src", "newfile.txt"));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("amadeus tools work end-to-end against mocked mounted workspace and unix socket", async () => {
  const mountsRoot = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-ws-"));
  const devDir = path.join(mountsRoot, DEV_ID);
  const projectDir = path.join(devDir, "project");
  const sockPath = path.join(devDir, "powershell.sock");
  await fs.mkdir(path.join(projectDir, "src"), { recursive: true });
  await fs.mkdir(path.join(projectDir, "node_modules", "pkg"), { recursive: true });
  await fs.writeFile(path.join(projectDir, "src", "app.js"), "const greeting = 'hello world';\nconsole.log(greeting);\n");
  await fs.writeFile(path.join(projectDir, "node_modules", "pkg", "index.js"), "hello world ignored\n");

  const deps = {
    mountsRoot,
    pilotCall: async ({ action, user }) => {
      assert.equal(user, "332387588");
      if (action === "devices") {
        return { devices: [{ id: DEV_ID, mode: "sshfs-powershell", shares: [{ id: "folder1", name: "MyPetProject", write: true }] }] };
      }
      if (action === "bindings") {
        return { bindings: [{ id: "b1", label: "DEV-PC" }] };
      }
      throw new Error("unexpected action " + action);
    },
  };

  // Start mock unix socket server mimicking amadeus-workspace-server
  const server = net.createServer((socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buf += chunk;
      if (buf.includes("\n")) {
        const req = JSON.parse(buf.trim());
        socket.end(JSON.stringify({ exitCode: 0, stdout: `ran: ${req.command}\n`, stderr: "" }) + "\n");
      }
    });
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));

  try {
    const st = await amadeusStatus(SESSION_KEY, deps);
    assert.equal(st.connected, true);
    assert.equal(st.folderName, "MyPetProject");

    const ls = await amadeusList(SESSION_KEY, { depth: 3 }, deps);
    assert.equal(ls.ok, true);
    assert.ok(ls.entries.includes("src/app.js"));
    assert.ok(!ls.entries.some((e) => e.includes("node_modules")));

    const rd = await amadeusRead(SESSION_KEY, { path: "src/app.js", startLine: 1, endLine: 1 }, deps);
    assert.equal(rd.ok, true);
    assert.equal(rd.content, "const greeting = 'hello world';");
    assert.equal(rd.truncated, true);

    const sr = await amadeusSearch(SESSION_KEY, { query: "hello world" }, deps);
    assert.equal(sr.ok, true);
    assert.equal(sr.matches.length, 1);
    assert.equal(sr.matches[0].path, "src/app.js");

    const rep = await amadeusWrite(
      SESSION_KEY,
      { path: "src/app.js", mode: "replace", target: "hello world", replacement: "hello amadeus" },
      deps
    );
    assert.equal(rep.ok, true);
    assert.equal(rep.replacements, 1);

    const wr = await amadeusWrite(
      SESSION_KEY,
      { path: "docs/notes.md", mode: "write", content: "# Hello\n" },
      deps
    );
    assert.equal(wr.ok, true);
    assert.equal(await fs.readFile(path.join(projectDir, "docs", "notes.md"), "utf8"), "# Hello\n");

    const ex = await amadeusExec(SESSION_KEY, { command: "git status" }, deps);
    assert.equal(ex.ok, true);
    assert.equal(ex.exitCode, 0);
    assert.equal(ex.stdout, "ran: git status\n");
  } finally {
    server.close();
    await fs.rm(mountsRoot, { recursive: true, force: true });
  }
});
