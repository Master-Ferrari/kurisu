import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";

import { createChatApiServer } from "./server.mjs";
import { credentials } from "./node-wire.mjs";
import { serveNode } from "../amadeus-node/worker.mjs";

test("AMADEUS_CORE_ONLY + Telegram poller: DM, /model, /think, /limits, /new, internal routes, and offline error reply", { timeout: 25000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tg-core-only-"));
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
  const nd1Fp = new X509Certificate(fs.readFileSync(nd1Cert.cert)).fingerprint256;

  const baseOwner = "364441410", regular = "702443695", noCodex = "7924698326";
  const internalKey = "t".repeat(48);
  const sharedUserBase = path.join(root, "users");
  const adminMetaPath = path.join(root, "admin-users.json");
  fs.mkdirSync(path.join(sharedUserBase, regular), { recursive: true });
  fs.mkdirSync(path.join(sharedUserBase, noCodex), { recursive: true });
  fs.writeFileSync(adminMetaPath, JSON.stringify({
    _aclVersion: 1,
    [baseOwner]: { allowed: true, admin: true, exec: true, codex: true, agy: true },
    [regular]: { allowed: true, admin: false, exec: true, codex: true, agy: true },
    [noCodex]: { allowed: true, admin: false, exec: true, codex: false, agy: true },
  }));

  const tgCalls = [];
  let nextMsgId = 1000;
  const fakeFetch = async (url, init = {}) => {
    const u = String(url);
    const m = u.match(/\/bot[^/]+\/([^?]+)/);
    const method = m ? m[1] : "";
    let body = {};
    try { body = init.body ? JSON.parse(String(init.body)) : {}; } catch {}
    tgCalls.push({ method, body });
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, result: { message_id: ++nextMsgId } };
      },
    };
  };

  const prevCoreOnly = process.env.AMADEUS_CORE_ONLY;
  process.env.AMADEUS_CORE_ONLY = "1";
  t.after(() => {
    if (prevCoreOnly === undefined) delete process.env.AMADEUS_CORE_ONLY;
    else process.env.AMADEUS_CORE_ONLY = prevCoreOnly;
  });

  const app = createChatApiServer({
    internalKey,
    botToken: "123456:TEST_TOKEN",
    fetchImpl: fakeFetch,
    stateDir: root,
    dbPath: path.join(root, "core.db"),
    enableTelegramPoller: false,
    adminMetaPath,
    vmOpts: { userBase: sharedUserBase },
    baseOwner,
    nodeConfig: {
      ...serverCert,
      host: "127.0.0.1",
      port: 0,
      nodes: [{ id: "nd1", engines: ["codex", "agy"], fingerprint: nd1Fp, trustedNative: true }],
    },
  });
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  t.after(() => { app.shutdown(); app.server.close(); });

  const makeMsg = (uid, text, msgId, threadId = 0) => ({
    update_id: msgId,
    message: {
      message_id: msgId,
      from: { id: Number(uid), is_bot: false, username: "u" + uid, first_name: "U" },
      chat: { id: Number(uid), type: "private" },
      ...(threadId > 0 ? { message_thread_id: threadId } : {}),
      text,
    },
  });

  // 0. When nd1 is offline, DM does not silently crash — replies with ⚠️ error instead.
  await app.telegramPoller.processUpdate(makeMsg(regular, "привет оффлайн", 100, 555));
  const offMsg = tgCalls.filter(c => c.method === "sendMessage" && c.body.chat_id === regular).at(-1);
  assert.match(offMsg?.body?.text || "", /⚠️/);

  // Connect real trusted native nd1 over loopback mTLS.
  const socket = tls.connect({
    ...credentials(nd1Cert),
    port: app.nodes.listener.address().port,
    host: "127.0.0.1",
    servername: "localhost",
  });
  await once(socket, "secureConnect");

  const seenTurns = [];
  const makeEngine = (name) => ({
    listModels: async () => [
      {
        id: name === "agy" ? "agy/gemini-nd1" : "openai/gpt-nd1",
        shortId: name === "agy" ? "gemini-nd1" : "gpt-nd1",
        name: name === "agy" ? "AGY · Gemini ND1" : "GPT ND1",
        thinkingOptions: ["low", "medium", "high"],
        isDefault: true,
      },
    ],
    getRateLimits: async () =>
      name === "agy"
        ? { ok: true, items: [{ group: "Gemini", label: "AGY Quota", remainingPercent: 72 }] }
        : { ok: true, providers: [{ displayName: "Codex", plan: "pro", windows: [{ label: "5ч", remainingPercent: 85 }] }] },
    async runTurn({ session, text, onThreadReady }) {
      seenTurns.push({ owner: session.owner, engine: name, model: session.model, text });
      onThreadReady({ engineThreadId: `${name}-tg-${seenTurns.length}`, engineCwd: "/repo" });
      return { status: "complete", text: `reply-from-${name}` };
    },
  });

  const link = await serveNode(socket, {
    id: "nd1",
    shared: true,
    trustedNative: true,
    sharedStorage: true,
    titles: new Map(),
    userBase: sharedUserBase,
    engines: { codex: makeEngine("codex"), agy: makeEngine("agy") },
  });
  t.after(() => link.close());

  // 1. /model, /think, /limits on an unlinked DM thread work via nd1 (no TypeError on core-only stubs).
  await app.telegramPoller.processUpdate(makeMsg(regular, "/model", 101));
  const modelMsg = tgCalls.filter(c => c.method === "sendMessage" && c.body.chat_id === regular).at(-1);
  assert.match(modelMsg?.body?.text || "", /gpt-nd1/);

  await app.telegramPoller.processUpdate(makeMsg(regular, "/think", 102));
  const thinkMsg = tgCalls.filter(c => c.method === "sendMessage" && c.body.chat_id === regular).at(-1);
  assert.match(thinkMsg?.body?.text || "", /уровень размышлений/);

  await app.telegramPoller.processUpdate(makeMsg(regular, "/limits", 103));
  const limitsMsg = tgCalls.filter(c => c.method === "sendMessage" && c.body.chat_id === regular).at(-1);
  assert.match(limitsMsg?.body?.text || "", /85%/);
  assert.match(limitsMsg?.body?.text || "", /72%/);

  // 2. Plain DM "привет" creates session on nd1, runs turn, and replies in Telegram.
  await app.telegramPoller.processUpdate(makeMsg(regular, "привет", 104));
  const regSess = app.db.findSessionByTgThread(regular, 0);
  assert.ok(regSess, "expected TG session created for regular user");
  assert.equal(regSess.nodeId, "nd1");
  assert.equal(regSess.engine, "codex");
  assert.equal(regSess.model, "openai/gpt-nd1");
  for (let i = 0; i < 150 && app.chatOrchestrator.getActiveRun(regSess.key); i++) await delay(20);
  await delay(50);
  assert.ok(seenTurns.some(x => x.owner === regular && x.engine === "codex" && x.text.includes("привет")));
  assert.ok(tgCalls.some(c => c.method === "sendMessage" && c.body.chat_id === regular && String(c.body.text).includes("reply-from-codex")));

  // 3. AGY-only user sending DM "привет" creates AGY session on nd1 and receives reply.
  await app.telegramPoller.processUpdate(makeMsg(noCodex, "привет", 105));
  const agySess = app.db.findSessionByTgThread(noCodex, 0);
  assert.ok(agySess, "expected TG session created for agy-only user");
  assert.equal(agySess.nodeId, "nd1");
  assert.equal(agySess.engine, "agy");
  assert.equal(agySess.model, "agy/gemini-nd1");
  for (let i = 0; i < 150 && app.chatOrchestrator.getActiveRun(agySess.key); i++) await delay(20);
  await delay(50);
  assert.ok(seenTurns.some(x => x.owner === noCodex && x.engine === "agy" && x.text.includes("привет")));
  assert.ok(tgCalls.some(c => c.method === "sendMessage" && c.body.chat_id === noCodex && String(c.body.text).includes("reply-from-agy")));

  // 4. /new replaces the thread session cleanly.
  await app.telegramPoller.processUpdate(makeMsg(regular, "/new", 106));
  const newSess = app.db.findSessionByTgThread(regular, 0);
  assert.ok(newSess && newSess.key !== regSess.key);
  assert.ok(tgCalls.some(c => c.method === "sendMessage" && c.body.chat_id === regular && c.body.text === "новый диалог создан."));

  // 5. Internal Telegram endpoints also work via nodes under AMADEUS_CORE_ONLY=1.
  const port = app.server.address().port;
  const limRes = await fetch(`http://127.0.0.1:${port}/internal/telegram/limits`, {
    method: "POST",
    headers: { "x-amadeus-internal-key": internalKey, "content-type": "application/json" },
    body: JSON.stringify({ owner: regular }),
  }).then(r => r.json());
  assert.equal(limRes.ok, true);
  assert.match(limRes.text, /85%/);
  assert.match(limRes.text, /72%/);

  const infoRes = await fetch(`http://127.0.0.1:${port}/internal/telegram/session-info`, {
    method: "POST",
    headers: { "x-amadeus-internal-key": internalKey, "content-type": "application/json" },
    body: JSON.stringify({ owner: regular, threadId: 999999 }),
  }).then(r => r.json());
  assert.equal(infoRes.ok, true);
  assert.equal(infoRes.model, "openai/gpt-nd1");
});
