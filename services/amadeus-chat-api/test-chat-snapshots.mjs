import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { createChatApiServer } from "./server.mjs";
import { createChatSnapshots, generateSnapshotId, isValidSnapshotId, parseSnapshotRef } from "./chat-snapshots.mjs";
import {
  createSnapshotsPane,
  buildChatSnapshotsModalOverlay,
  formatDeleteSnapshotsWarning,
} from "./public/modules/snapshots-pane.js";

const INTERNAL_KEY = "s".repeat(48);
const OWNER_A = "332387588";
const OWNER_B = "187882872";

function httpRequest(port, reqPath, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload =
      body === null || body === undefined
        ? null
        : Buffer.isBuffer(body)
          ? body
          : typeof body === "string"
            ? Buffer.from(body, "utf8")
            : Buffer.from(JSON.stringify(body), "utf8");
    const reqHeaders = {
      ...(payload && typeof body === "object" && !Buffer.isBuffer(body)
        ? { "Content-Type": "application/json" }
        : {}),
      ...(payload ? { "Content-Length": String(payload.length) } : {}),
      ...headers,
    };
    const req = http.request(
      { hostname: "127.0.0.1", port, path: reqPath, method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, buf, text, json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function createTestServer(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-snap-test-"));
  const userBase = path.join(tmpDir, "user-repos");
  const ownerADir = path.join(userBase, OWNER_A);
  fs.mkdirSync(ownerADir, { recursive: true });

  const srv = createChatApiServer({
    internalKey: INTERNAL_KEY,
    dbPath: path.join(tmpDir, "amadeus.db"),
    openclawDir: path.join(tmpDir, "openclaw"),
    vmOpts: { userBase },
    mediaOpts: { userBase },
    enableTelegramPoller: false,
    codexEngine: {
      listModels: async () => [{ id: "openai/gpt-6.3-astra", shortId: "gpt-6.3-astra", thinkingOptions: ["medium", "high"] }],
      runTurn: async () => ({ text: "ok" }),
    },
    agyEngine: {
      listModels: async () => [{ id: "agy/gemini-4-neon", shortId: "gemini-4-neon", thinkingOptions: ["medium", "high"] }],
      runTurn: async () => ({ text: "ok" }),
    },
  });

  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  const { port } = srv.server.address();
  t.after(async () => {
    await new Promise((resolve) => srv.server.close(resolve));
    try {
      srv.db.close();
    } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  return { srv, port, tmpDir, ownerADir };
}

test("snapshot IDs are 16 lowercase alphanumeric chars and refs parse cleanly", () => {
  const seen = new Set();
  for (let i = 0; i < 40; i++) {
    const id = generateSnapshotId();
    assert.equal(id.length, 16);
    assert.ok(isValidSnapshotId(id));
    seen.add(id);
  }
  assert.equal(seen.size, 40);

  const id = "f76g4f73fg12ab34";
  const r1 = parseSnapshotRef(`https://amadeus.master-ferrari.com/snapshots/${id}`);
  assert.equal(r1.isSnapshot, true);
  assert.equal(r1.snapshotId, id);
  assert.equal(r1.messageNum, null);

  const r2 = parseSnapshotRef(`amadeus.master-ferrari.com/snapshots/${id}/3`);
  assert.equal(r2.isSnapshot, true);
  assert.equal(r2.snapshotId, id);
  assert.equal(r2.messageNum, 3);

  const r3 = parseSnapshotRef(`https://amadeus.master-ferrari.com/snapshots/${id}#5`);
  assert.equal(r3.isSnapshot, true);
  assert.equal(r3.snapshotId, id);
  assert.equal(r3.messageNum, 5);

  const r4 = parseSnapshotRef(`/snapshots/${id}/notnum`);
  assert.equal(r4.isSnapshot, true);
  assert.equal(r4.invalidMessageNum, true);
});

test("chat snapshots: create multiple, sanitize media/execs/diffs, serve public, revoke, and cascade on chat delete", async (t) => {
  const { srv, port, ownerADir } = await createTestServer(t);

  const imgPath = path.join(ownerADir, "demo.png");
  const svgPath = path.join(ownerADir, "vector.svg");
  const secretPath = path.join(ownerADir, ".env");
  fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]));
  fs.writeFileSync(svgPath, "<svg><script>alert(1)</script></svg>");
  fs.writeFileSync(secretPath, "API_KEY=supersecret");

  const sess = srv.db.createSession(OWNER_A, {
    engine: "agy",
    title: "секретный рефакторинг",
    model: "agy/gemini-4-neon",
    workspace: { mode: "vm", rootId: "personal", relPath: ".", name: "личное" },
  });
  srv.db.appendMessage({
    sessionKey: sess.key,
    owner: OWNER_A,
    role: "user",
    text: "привет, проверь картинку и конфиг",
    files: [{ absPath: imgPath, name: "demo.png", mime: "image/png" }],
  });
  srv.db.appendMessage({
    sessionKey: sess.key,
    owner: OWNER_A,
    role: "assistant",
    text: "готово! вот разбор и артефакт.",
    model: "agy/gemini-4-neon",
    tools: ["read_file", "run_command"],
    execs: [{ cmd: "echo SECRET_ENV=123", exitCode: 0, output: "SECRET_ENV=123" }],
    diffs: [{ path: "secret.js", added: 1, removed: 0, patch: "+const tok='xyz'" }],
    artifacts: [{ name: "plan.md", title: "План", path: "/home/secret/plan.md", content: "# План\nшаг 1" }],
    files: [
      { absPath: svgPath, name: "vector.svg", mime: "image/svg+xml" },
      { absPath: secretPath, name: ".env", mime: "text/plain" },
    ],
  });

  const authA = { "X-Amadeus-Internal-Key": INTERNAL_KEY, "X-Amadeus-Owner": OWNER_A };
  const authB = { "X-Amadeus-Internal-Key": INTERNAL_KEY, "X-Amadeus-Owner": OWNER_B };

  // Create two snapshots for the same chat
  const c1 = await httpRequest(port, "/app/api/snapshots", {
    method: "POST",
    headers: authA,
    body: { sessionKey: sess.key },
  });
  assert.equal(c1.status, 200);
  assert.equal(c1.json.ok, true);
  assert.match(c1.json.snapshot.id, /^[a-z0-9]{16}$/);
  assert.equal(c1.json.snapshot.url, `https://amadeus.master-ferrari.com/snapshots/${c1.json.snapshot.id}`);

  const c2 = await httpRequest(port, "/app/api/snapshots", {
    method: "POST",
    headers: authA,
    body: { sessionKey: sess.key },
  });
  assert.equal(c2.status, 200);
  assert.notEqual(c2.json.snapshot.id, c1.json.snapshot.id);

  // GET /app/api/sessions reports snapshotCount = 2
  const sessList = await httpRequest(port, "/app/api/sessions", { headers: authA });
  assert.equal(sessList.status, 200);
  const listed = sessList.json.sessions.find((s) => s.key === sess.key);
  assert.equal(listed.snapshotCount, 2);

  // Public HTML shell & OG tags (no auth required!)
  const pageRes = await httpRequest(port, `/snapshots/${c1.json.snapshot.id}`);
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers["content-type"], /text\/html/);
  assert.equal(pageRes.headers["x-robots-tag"], "noindex, nofollow");
  assert.match(pageRes.text, /og:title/);
  assert.match(pageRes.text, /\/app\/snapshot\.js/);
  assert.match(pageRes.text, new RegExp(`data-snapshot-id="${c1.json.snapshot.id}"`));

  // Public JSON data is sanitized
  const dataRes = await httpRequest(port, `/snapshots/${c1.json.snapshot.id}/data`);
  assert.equal(dataRes.status, 200);
  const snap = dataRes.json.snapshot;
  assert.equal(snap.messageCount, 2);
  assert.equal(snap.owner, undefined);
  assert.equal(snap.sessionKey, undefined);
  assert.equal(snap.messages[1].execs, undefined);
  assert.equal(snap.messages[1].diffs, undefined);
  assert.equal(snap.messages[1].artifacts[0].path, undefined);
  assert.equal(snap.messages[1].artifacts[0].content, "# План\nшаг 1");
  // .env must be stripped, only vector.svg remains in msg[1].files
  assert.equal(snap.messages[1].files.length, 1);
  assert.equal(snap.messages[1].files[0].name, "vector.svg");

  // Public media streaming: PNG inline + Range, SVG forced attachment!
  const pngFile = snap.messages[0].files[0];
  const pngRes = await httpRequest(port, pngFile.url);
  assert.equal(pngRes.status, 200);
  assert.equal(pngRes.headers["content-type"], "image/png");
  assert.match(pngRes.headers["content-disposition"], /^inline;/);
  assert.equal(pngRes.buf.length, 12);

  const pngRange = await httpRequest(port, pngFile.url, { headers: { Range: "bytes=0-3" } });
  assert.equal(pngRange.status, 206);
  assert.equal(pngRange.headers["content-range"], "bytes 0-3/12");
  assert.equal(pngRange.buf.length, 4);

  const svgFile = snap.messages[1].files[0];
  const svgRes = await httpRequest(port, svgFile.url);
  assert.equal(svgRes.status, 200);
  assert.match(svgRes.headers["content-disposition"], /^attachment;/);

  // Another user cannot update or revoke OWNER_A's snapshot
  const badUpdate = await httpRequest(port, "/app/api/snapshots/update", {
    method: "POST",
    headers: authB,
    body: { id: c1.json.snapshot.id },
  });
  assert.equal(badUpdate.status, 404);

  const badRevoke = await httpRequest(port, "/app/api/snapshots/revoke", {
    method: "POST",
    headers: authB,
    body: { id: c1.json.snapshot.id },
  });
  assert.equal(badRevoke.status, 404);

  // Append new message + file + rename chat, then update snapshot #1 in-place
  const extraImgPath = path.join(ownerADir, "extra.png");
  fs.writeFileSync(extraImgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9, 8, 7, 6]));
  srv.db.patchSession(sess.key, OWNER_A, { title: "обновлённый рефакторинг" });
  srv.db.appendMessage({
    sessionKey: sess.key,
    owner: OWNER_A,
    role: "user",
    text: "добавил ещё один шаг после снапшота",
    files: [{ absPath: extraImgPath, name: "extra.png", mime: "image/png" }],
  });
  const beforeCreatedAt = c1.json.snapshot.createdAt;
  await new Promise((r) => setTimeout(r, 10));

  const upd1 = await httpRequest(port, "/app/api/snapshots/update", {
    method: "POST",
    headers: authA,
    body: { id: c1.json.snapshot.id },
  });
  assert.equal(upd1.status, 200);
  assert.equal(upd1.json.ok, true);
  assert.equal(upd1.json.snapshot.id, c1.json.snapshot.id);
  assert.equal(upd1.json.snapshot.url, c1.json.snapshot.url);
  assert.equal(upd1.json.snapshot.title, "обновлённый рефакторинг");
  assert.equal(upd1.json.snapshot.messageCount, 3);
  assert.ok(upd1.json.snapshot.createdAt >= beforeCreatedAt);

  // Snapshot count did not increase
  const sessListAfterUpd = await httpRequest(port, "/app/api/sessions", { headers: authA });
  assert.equal(sessListAfterUpd.json.sessions.find((s) => s.key === sess.key).snapshotCount, 2);

  // Updated public data has new message, preserves old media fileId, adds new media
  const dataAfterUpd = await httpRequest(port, `/snapshots/${c1.json.snapshot.id}/data`);
  assert.equal(dataAfterUpd.status, 200);
  const snapUpd = dataAfterUpd.json.snapshot;
  assert.equal(snapUpd.title, "обновлённый рефакторинг");
  assert.equal(snapUpd.messageCount, 3);
  assert.equal(snapUpd.messages[2].text, "добавил ещё один шаг после снапшота");
  assert.equal(snapUpd.messages[0].files[0].url, pngFile.url);
  assert.equal((await httpRequest(port, pngFile.url)).status, 200);
  assert.equal((await httpRequest(port, snapUpd.messages[2].files[0].url)).status, 200);

  // Non-existent snapshot update returns 404
  const missingUpd = await httpRequest(port, "/app/api/snapshots/update", {
    method: "POST",
    headers: authA,
    body: { id: "0000000000000000" },
  });
  assert.equal(missingUpd.status, 404);

  // OWNER_A revokes snapshot #1 -> HTML, data, media immediately 404
  const okRevoke = await httpRequest(port, "/app/api/snapshots/revoke", {
    method: "POST",
    headers: authA,
    body: { id: c1.json.snapshot.id },
  });
  assert.equal(okRevoke.status, 200);
  assert.equal((await httpRequest(port, `/snapshots/${c1.json.snapshot.id}`)).status, 404);
  assert.equal((await httpRequest(port, `/snapshots/${c1.json.snapshot.id}/data`)).status, 404);
  assert.equal((await httpRequest(port, pngFile.url)).status, 404);

  // Snapshot #2 still lives until chat is deleted
  assert.equal((await httpRequest(port, `/snapshots/${c2.json.snapshot.id}/data`)).status, 200);

  // Delete session -> snapshot #2 cascades and dies!
  const delRes = await httpRequest(port, "/app/api/sessions/delete", {
    method: "POST",
    headers: authA,
    body: { sessionKey: sess.key },
  });
  assert.equal(delRes.status, 200);
  assert.equal((await httpRequest(port, `/snapshots/${c2.json.snapshot.id}`)).status, 404);
  assert.equal((await httpRequest(port, `/snapshots/${c2.json.snapshot.id}/data`)).status, 404);
});

test("agent MCP tools (read_chat, search_messages) can read/search public snapshots across users, while send/wait reject", async (t) => {
  const { srv, port } = await createTestServer(t);

  const sessA = srv.db.createSession(OWNER_A, { engine: "agy", title: "диалог про физику", model: "agy/gemini-4-neon" });
  srv.db.appendMessage({ sessionKey: sessA.key, owner: OWNER_A, role: "user", text: "объясни эффект Доплера простыми словами" });
  srv.db.appendMessage({ sessionKey: sessA.key, owner: OWNER_A, role: "assistant", text: "эффект Доплера — изменение частоты волны при движении источника." });
  srv.db.appendMessage({ sessionKey: sessA.key, owner: OWNER_A, role: "user", text: "а приведи пример со скорой помощью" });
  srv.db.appendMessage({ sessionKey: sessA.key, owner: OWNER_A, role: "assistant", text: "сирена скорой звучит выше при приближении и ниже при удалении." });

  const authA = { "X-Amadeus-Internal-Key": INTERNAL_KEY, "X-Amadeus-Owner": OWNER_A };
  const created = await httpRequest(port, "/app/api/snapshots", {
    method: "POST",
    headers: authA,
    body: { sessionKey: sessA.key },
  });
  const snapUrl = created.json.snapshot.url;

  // Issue a scoped legacy-chat token for OWNER_B (a DIFFERENT user's agent!)
  const sessB = srv.db.createSession(OWNER_B, { engine: "agy", title: "чат друга" });
  const tokenB = srv.pcWorkspaceProxy.mintToken({
    owner: OWNER_B,
    sessionKey: sessB.key,
    purpose: "legacy-chat",
  });
  const mcpAuthB = { Authorization: `Bearer ${tokenB}` };

  // 1. Full read of snapshot via public URL
  const rFull = await httpRequest(port, "/internal/legacy-chat", {
    method: "POST",
    headers: mcpAuthB,
    body: { action: "read", ref: snapUrl },
  });
  assert.equal(rFull.status, 200);
  assert.equal(rFull.json.ok, true);
  assert.equal(rFull.json.mode, "initial_full");
  assert.equal(rFull.json.chat.isSnapshot, true);
  assert.equal(rFull.json.totalMessages, 4);
  assert.equal(rFull.json.messages.length, 4);

  // 2. Range read (fromMessage / toMessage)
  const rRange = await httpRequest(port, "/internal/legacy-chat", {
    method: "POST",
    headers: mcpAuthB,
    body: { action: "read", ref: snapUrl, fromMessage: 2, toMessage: 3 },
  });
  assert.equal(rRange.json.ok, true);
  assert.equal(rRange.json.mode, "selected_range");
  assert.deepEqual(rRange.json.messages.map((m) => m.num), [2, 3]);

  // 3. Direct message link (<url>/4 and <url>#2)
  const rSingle = await httpRequest(port, "/internal/legacy-chat", {
    method: "POST",
    headers: mcpAuthB,
    body: { action: "read", ref: `${snapUrl}/4` },
  });
  assert.equal(rSingle.json.ok, true);
  assert.equal(rSingle.json.mode, "single_message");
  assert.equal(rSingle.json.messageNum, 4);
  assert.match(rSingle.json.messages[0].text, /сирена скорой/);

  // 4. search_messages inside snapshot
  const rSearch = await httpRequest(port, "/internal/legacy-chat", {
    method: "POST",
    headers: mcpAuthB,
    body: { action: "search_messages", ref: snapUrl, query: "скорой", role: "assistant" },
  });
  assert.equal(rSearch.json.ok, true);
  assert.equal(rSearch.json.totalMatches, 1);
  assert.equal(rSearch.json.matches[0].num, 4);
  assert.equal(rSearch.json.matches[0].snapshot, true);

  // 5. send_to_chat and wait_for_chat reject snapshot links cleanly
  const rSend = await httpRequest(port, "/internal/legacy-chat", {
    method: "POST",
    headers: mcpAuthB,
    body: { action: "send", ref: snapUrl, message: "привет" },
  });
  assert.equal(rSend.json.ok, false);
  assert.match(rSend.json.error, /снапшот/i);

  const rWait = await httpRequest(port, "/internal/legacy-chat", {
    method: "POST",
    headers: mcpAuthB,
    body: { action: "wait", ref: snapUrl },
  });
  assert.equal(rWait.json.ok, false);
  assert.match(rWait.json.error, /снапшот/i);

  // 6. After revoke, read_chat returns ok: false
  await httpRequest(port, "/app/api/snapshots/revoke", {
    method: "POST",
    headers: authA,
    body: { id: created.json.snapshot.id },
  });
  const rAfter = await httpRequest(port, "/internal/legacy-chat", {
    method: "POST",
    headers: mcpAuthB,
    body: { action: "read", ref: snapUrl, resetCursor: true },
  });
  assert.equal(rAfter.json.ok, false);
  assert.match(rAfter.json.error, /отозван|не найден/i);
});

test("delete-chat snapshot warning text and snapshots pane/modal revoke confirmation", async () => {
  assert.equal(formatDeleteSnapshotsWarning(4), "вместе с чатом исчезнут его снапшоты: 4");
  assert.equal(formatDeleteSnapshotsWarning(0), "");
  assert.equal(formatDeleteSnapshotsWarning(-2), "");

  const modalsSrc = fs.readFileSync(new URL("./public/modules/modals.js", import.meta.url), "utf8");
  assert.match(modalsSrc, /formatDeleteSnapshotsWarning\(snapCount\)/);

  const updatedCalls = [];
  const mkCtx = (modal, sessions = []) => ({
    state: { cols: 80, rows: 30, modal, sessions, models: [], me: {} },
    draw() {},
    deleteSession: async () => {},
    showNotice() {},
    copyTextToClipboard: async () => true,
    createChatSnapshot: async () => {},
    updateChatSnapshot: async (id, sk) => {
      updatedCalls.push({ id, sk });
    },
    revokeChatSnapshot: async () => {},
    openSnapshotsView() {},
  });

  // Snapshots pane one-click update + confirm-before-revoke flow
  const calls = [];
  const snap = {
    id: "abcd1234efgh5678",
    sessionKey: "s1",
    title: "мой чат",
    messageCount: 5,
    createdAt: Date.now() - 60_000,
    url: "https://amadeus.master-ferrari.com/snapshots/abcd1234efgh5678",
  };
  const updatedSnap = {
    ...snap,
    messageCount: 9,
    createdAt: Date.now(),
  };
  const pane = createSnapshotsPane({
    getOwner: () => "1",
    getSessions: () => [{ key: "s1" }],
    draw() {},
    showNotice() {},
    copyTextToClipboard: async () => true,
    selectSession() {},
    api: async (url, opts) => {
      calls.push({ url, opts });
      if (url === "/app/api/snapshots") return { ok: true, snapshots: [snap] };
      if (url === "/app/api/snapshots/update") return { ok: true, snapshot: updatedSnap };
      return { ok: true, deleted: true };
    },
  });
  await pane.refresh();
  const scrollItems = () => pane.build(60, 24, 2, 2).find((i) => i.id === "sn-list").items;
  // One-click update works without confirmation and updates message count in list
  await scrollItems().find((i) => i.text === "[обновить]").onActivate();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "/app/api/snapshots/update");
  assert.ok(scrollItems().some((i) => String(i.text || "").includes("сообщений: 9")));

  scrollItems().find((i) => i.text === "[отозвать]").onActivate();
  assert.equal(calls.length, 2);
  await scrollItems().find((i) => i.text === "[подтвердить]").onActivate();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].url, "/app/api/snapshots/revoke");

  // Chat snapshots modal renders create + update (one-click) + revoke
  const modalCtx = mkCtx({
    kind: "chat-snapshots",
    sessionKey: "s1",
    title: "мой чат",
    loading: false,
    busy: false,
    creating: false,
    updatingId: "",
    items: [snap],
    confirmId: "",
    error: "",
  });
  const mOv = buildChatSnapshotsModalOverlay(modalCtx);
  assert.ok(mOv.items.find((i) => i.id === "csm-create" && i.text === "[создать снапшот]"));
  const modalScrollItems = mOv.items.find((i) => i.id === "csm-scroll").items;
  assert.ok(modalScrollItems.some((i) => i.text === "[отозвать]"));
  const modalUpdateBtn = modalScrollItems.find((i) => i.text === "[обновить]");
  assert.ok(modalUpdateBtn);
  await modalUpdateBtn.onActivate();
  assert.deepEqual(updatedCalls, [{ id: snap.id, sk: "s1" }]);
});
