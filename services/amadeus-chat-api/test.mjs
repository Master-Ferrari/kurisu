import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseTelegramInput } from "./admin-service.mjs";
import { parseAgyModelsOutput } from "./agy-backend.mjs";
import {
  computeUnifiedDiff,
  enrichDiffEntries,
  extractDiffsFromToolCall,
  mergeDiffEntries,
  parseApplyPatchText,
} from "./diff-utils.mjs";
import { decodeLoginCodeTimestamp } from "./login-codes.mjs";
import { createChatApiServer } from "./server.mjs";
import { StateStore } from "./state-store.mjs";
import { createSubagentManager, readAgyBrainTranscript } from "./subagents.mjs";
import { shortenTopicTitle } from "./topic-titles.mjs";
import {
  classifySession,
  formatHistoryMessages,
  isSessionOwnedBy,
  mintProjectSessionKey,
  resolveAgentForOwner,
} from "./user-scope.mjs";
import { createVmDirectory, listVmDirectories } from "./vm-browser.mjs";

const INTERNAL_KEY = "a".repeat(40);

test("user-scope strictly isolates sessions by owner ID (including forks in stateStore)", () => {
  const store = new StateStore(null);
  store.upsertSession("agent:admin:web:fork-1", { owner: "332387588", title: "Форк" });
  assert.equal(isSessionOwnedBy("agent:main:telegram:direct:1127143625:thread:1127143625:99", "1127143625", store), true);
  assert.equal(isSessionOwnedBy("agent:admin:amadeus:direct:332387588:proj-1234", "332387588", store), true);
  assert.equal(isSessionOwnedBy("agent:admin:web:fork-1", "332387588", store), true);
  assert.equal(isSessionOwnedBy("agent:admin:web:fork-1", "1127143625", store), false);
  assert.equal(isSessionOwnedBy("agent:main:telegram:direct:1127143625:thread:1127143625:99", "332387588", store), false);
});

test("resolveAgentForOwner maps admins and defaults friends to main", () => {
  const cfg = {
    bindings: [
      { agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "332387588" } } },
      { agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } },
    ],
  };
  assert.equal(resolveAgentForOwner("332387588", cfg), "admin");
  assert.equal(resolveAgentForOwner("364441410", cfg), "admin");
  assert.equal(resolveAgentForOwner("1127143625", cfg), "main");
});

test("formatHistoryMessages strips workspace prefix, keeps entryId and tool badges", () => {
  const formatted = formatHistoryMessages([
    { role: "user", content: [{ type: "text", text: "[Amadeus workspace: VM dir /tmp/x]\n\nПривет" }], __openclaw: { id: "e1" }, timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", name: "amadeus_list" }], timestamp: 2 },
    { role: "toolResult", content: [{ type: "text", text: "huge raw json" }], timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "Вот файлы" }], __openclaw: { id: "e4" }, timestamp: 4 },
  ]);
  assert.equal(formatted.length, 2);
  assert.equal(formatted[0].text, "Привет");
  assert.equal(formatted[0].entryId, "e1");
  assert.deepEqual(formatted[1].tools, ["amadeus_list"]);
  assert.equal(formatted[1].text, "Вот файлы");
});

test("vm-browser isolates per-user personal roots and blocks traversal", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-vm-"));
  const userBase = path.join(tmp, "user-repos");
  await fs.mkdir(path.join(userBase, "332387588", "tile-project"), { recursive: true });
  const opts = { userBase };
  try {
    // Admin sees ONLY their own personal folder (no shared workspace/repos)
    const adminList = await listVmDirectories("332387588", "", ".", opts);
    assert.deepEqual(adminList.roots.map((r) => r.id), ["personal"]);
    assert.ok(adminList.dirs.some((d) => d.name === "tile-project"));

    // Regular friend sees ONLY their own personal folder and does NOT see admin's projects
    const friendList = await listVmDirectories("941254601", "repos", ".", opts);
    assert.deepEqual(friendList.roots.map((r) => r.id), ["personal"]);
    assert.ok(!friendList.dirs.some((d) => d.name === "tile-project"));

    const created = await createVmDirectory("941254601", "personal", ".", "my-bot", opts);
    assert.equal(created.name, "my-bot");
    await assert.rejects(() => listVmDirectories("941254601", "personal", "../..", opts), /escapes/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("chat API supports fork, per-chat workspace binding, and Telegram blockquote mirror", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-api-"));
  const stateStore = new StateStore(path.join(tmp, "state.json"));
  const vmOpts = { userBase: path.join(tmp, "user-repos") };
  await fs.mkdir(path.join(vmOpts.userBase, "332387588", "demo"), { recursive: true });

  const tgCalls = [];
  const mockFetch = async (url, init) => {
    tgCalls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 700 + tgCalls.length } }) };
  };

  const mockGateway = {
    ready: true,
    async request(method, params) {
      if (method === "models.list") {
        return {
          models: [
            { id: "gpt-6.2-astra", provider: "openai", name: "GPT-6.2 Astra", reasoning: true, thinkingLevels: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }] },
            { id: "gpt-5.4-nano", provider: "openai", name: "GPT-5.4 Nano", reasoning: false },
          ],
        };
      }
      if (method === "sessions.list") {
        return {
          sessions: [
            { key: "agent:admin:telegram:direct:332387588:thread:332387588:1", updatedAt: 200 },
            { key: "agent:main:telegram:direct:1127143625:thread:1127143625:2", updatedAt: 300 },
          ],
        };
      }
      if (method === "sessions.fork") {
        return { sessionKey: "agent:admin:web:fork-xyz", editorText: "Предыдущий промпт" };
      }
      if (method === "sessions.rewind") {
        return { ok: true, editorText: "Повторный промпт" };
      }
      if (method === "chat.send") {
        return { ok: true, runId: "run-mirror-1", status: "accepted" };
      }
      if (method === "chat.history") {
        return { messages: [{ role: "user", content: "hi", __openclaw: { id: "e1" }, timestamp: 10 }] };
      }
      return { ok: true };
    },
  };

  const { server, handleGatewayEvent } = createChatApiServer({
    gateway: mockGateway,
    openclawConfig: {
      bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "332387588" } } }],
      channels: { telegram: { accounts: { default: { botToken: "123:FAKE" } } } },
    },
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore,
    vmOpts,
    fetchImpl: mockFetch,
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrs = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": "332387588",
    "content-type": "application/json",
  };

  try {
    // Bind VM folder to TG session
    const wsRes = await fetch(`${base}/app/api/sessions/workspace`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        sessionKey: "agent:admin:telegram:direct:332387588:thread:332387588:1",
        mode: "vm",
        rootId: "personal",
        relPath: "demo",
      }),
    });
    assert.equal(wsRes.status, 200);
    const wsJson = await wsRes.json();
    assert.equal(wsJson.workspace.mode, "vm");
    assert.equal(wsJson.workspace.name, "demo");

    // Fork that session natively -> inherits workspace binding and is strictly owned by 332387588
    const forkRes = await fetch(`${base}/app/api/sessions/fork`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        sessionKey: "agent:admin:telegram:direct:332387588:thread:332387588:1",
        entryId: "e1",
        title: "Ветка эксперимента",
      }),
    });
    assert.equal(forkRes.status, 200);
    const forkJson = await forkRes.json();
    assert.equal(forkJson.session.key, "agent:admin:web:fork-xyz");
    assert.equal(forkJson.session.workspace.mode, "vm");
    assert.equal(forkJson.editorText, "Предыдущий промпт");

    // Another user cannot read the forked session
    const crossFork = await fetch(
      `${base}/app/api/sessions/history?key=${encodeURIComponent("agent:admin:web:fork-xyz")}`,
      { headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "1127143625" } }
    );
    assert.equal(crossFork.status, 403);

    // Send with Telegram mirror -> silent blockquote echo + final reply attached via reply_parameters
    const sendRes = await fetch(`${base}/app/api/sessions/send`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        sessionKey: "agent:admin:telegram:direct:332387588:thread:332387588:1",
        message: "Проверь сборку",
        deliver: true,
      }),
    });
    assert.equal(sendRes.status, 200);
    assert.equal(tgCalls.length, 1);
    assert.equal(tgCalls[0].body.disable_notification, true);
    assert.ok(tgCalls[0].body.text.includes("<blockquote>Проверь сборку</blockquote>"));

    handleGatewayEvent({
      event: "chat",
      payload: {
        sessionKey: "agent:admin:telegram:direct:332387588:thread:332387588:1",
        runId: "run-mirror-1",
        state: "final",
        message: { role: "assistant", content: [{ type: "text", text: "Сборка зелёная!" }] },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(tgCalls.length, 2);
    assert.equal(tgCalls[1].body.text, "Сборка зелёная!");
    assert.equal(tgCalls[1].body.reply_parameters.message_id, 701);

    assert.equal(classifySession(forkJson.session, stateStore).source, "amadeus");
    assert.ok(mintProjectSessionKey("main", "1127143625", "tile").endsWith(":tile"));

    // Verify framemono static assets are served
    const fmRes = await fetch(`${base}/app/framemono/index.js`);
    assert.equal(fmRes.status, 200);
    assert.match(await fmRes.text(), /export class FrameMono/);

    // Verify device pairing approval routes
    const appRes = await fetch(`${base}/app/api/devices/approve`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ id: "req-1", topic: 0 }),
    });
    assert.equal(appRes.status, 200);

    // Verify /app/api/models + /app/api/sessions/patch (rename, pin, model, xhigh thinking)
    const modelsRes = await fetch(`${base}/app/api/models`, { headers: hdrs });
    assert.equal(modelsRes.status, 200);
    const modelsJson = await modelsRes.json();
    assert.equal(modelsJson.models.length, 2);
    assert.deepEqual(modelsJson.models[0].thinkingOptions, ["low", "medium", "high", "xhigh"]);

    const patchRes = await fetch(`${base}/app/api/sessions/patch`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        sessionKey: "agent:admin:telegram:direct:332387588:thread:332387588:1",
        title: "Главный рабочий тред",
        pinned: true,
        model: "openai/gpt-6.2-astra",
        thinkingLevel: "xhigh",
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = await patchRes.json();
    assert.equal(patchJson.session.title, "Главный рабочий тред");
    assert.equal(patchJson.session.pinned, true);
    assert.equal(patchJson.session.model, "openai/gpt-6.2-astra");
    assert.equal(patchJson.session.thinkingLevel, "xhigh");

    // Verify /app/api/sessions/rewind ("скачок в прошлое")
    const rwRes = await fetch(`${base}/app/api/sessions/rewind`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        sessionKey: "agent:admin:telegram:direct:332387588:thread:332387588:1",
        entryId: "e1",
      }),
    });
    assert.equal(rwRes.status, 200);
    const rwJson = await rwRes.json();
    assert.equal(rwJson.editorText, "Повторный промпт");

    // Verify /app/api/sessions/read and /app/api/sessions/delete
    const readRes = await fetch(`${base}/app/api/sessions/read`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: "agent:admin:web:fork-xyz" }),
    });
    assert.equal(readRes.status, 200);

    const delRes = await fetch(`${base}/app/api/sessions/delete`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: "agent:admin:web:fork-xyz" }),
    });
    assert.equal(delRes.status, 200);
    assert.equal(stateStore.getSession("agent:admin:web:fork-xyz"), null);
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("classifySession resolves real Telegram topic titles with graceful fallback", () => {
  const hints = {
    byThreadId: new Map([["310144", "дай exe амадеуса"]]),
    bySessionKey: new Map([
      ["agent:admin:telegram:direct:364441410:thread:364441410:310092", "Сгенерирован арт по Вратам Штейна"],
    ]),
  };
  const s1 = classifySession(
    { key: "agent:admin:telegram:direct:364441410:thread:364441410:310144", updatedAt: 10 },
    null,
    hints
  );
  assert.equal(s1.title, "дай exe амадеуса");

  const s2 = classifySession(
    { key: "agent:admin:telegram:direct:364441410:thread:364441410:310092", updatedAt: 10 },
    null,
    hints
  );
  assert.equal(s2.title, "Сгенерирован арт по Вратам Штейна");

  const s3 = classifySession(
    {
      key: "agent:admin:telegram:direct:364441410:thread:364441410:999999",
      lastMessagePreview: "Привет, проверь пожалуйста сборку",
      updatedAt: 10,
    },
    null,
    hints
  );
  assert.equal(s3.title, "Привет, проверь пожалуйста сборку");

  assert.equal(
    shortenTopicTitle("Первое короткое предложение. Второе длинное предложение про детали.", 48),
    "Первое короткое предложение"
  );
});

test("MIDI parser preserves all melodic and channel-9 drum notes including sustain pedal", async () => {
  await import("./public/midi.js");
  const { parseMidi } = globalThis.__AmadeusMIDI;
  assert.equal(typeof parseMidi, "function");

  // Build minimal valid Format-0 SMF: tempo + ch0 C4 (with sustain pedal) + ch9 kick 36 + EOT
  const track = [
    0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20, // tempo 500000 us/beat (120 BPM)
    0x00, 0xc0, 80,                           // ch0 prog 80 (Square Lead)
    0x00, 0xb0, 64, 127,                      // ch0 sustain down
    0x00, 0x90, 60, 100,                      // ch0 note 60 on
    0x00, 0x99, 36, 110,                      // ch9 drum 36 on
    0x60, 0x80, 60, 0,                        // ch0 note 60 off (held by sustain!)
    0x00, 0x89, 36, 0,                        // ch9 drum 36 off
    0x60, 0xb0, 64, 0,                        // ch0 sustain up -> finishes ch0 note at 192 ticks
    0x00, 0xff, 0x2f, 0x00,                   // end of track
  ];
  const hdr = [
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x00, 0xc0, // 192 PPQN
    0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, track.length,
    ...track,
  ];
  const parsed = parseMidi(new Uint8Array(hdr).buffer);
  assert.equal(parsed.notes.length, 2);
  const melodic = parsed.notes.find((n) => n.ch === 0);
  const drum = parsed.notes.find((n) => n.ch === 9);
  assert.ok(melodic && drum);
  assert.equal(melodic.program, 80);
  assert.ok(melodic.dur >= 0.45, `expected sustain-extended duration ~0.5s, got ${melodic.dur}`);
  assert.equal(drum.note, 36);
});

test("media attachments & Telegram DM topic creation work with strict owner isolation", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-media-"));
  const mediaDir = path.join(tmp, "media", "outbound");
  await fs.mkdir(mediaDir, { recursive: true });
  const imgFile = path.join(mediaDir, "steins-gate---79b76f61-6225-41ee-ba2f-e024d34599f5.png");
  const secretFile = path.join(tmp, "openclaw.json");
  await fs.writeFile(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await fs.writeFile(secretFile, JSON.stringify({ secret: "nope" }));

  const stateStore = new StateStore(path.join(tmp, "state.json"));
  const tgCalls = [];
  const mockFetch = async (url, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    tgCalls.push({ url, body });
    if (url.includes("/createForumTopic")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_thread_id: 555777, name: body.name } }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 901 } }) };
  };

  const mockGateway = {
    ready: true,
    async request(method) {
      if (method === "chat.history") {
        return {
          messages: [
            { role: "user", content: "Сгенерируй картинку", __openclaw: { id: "u1" }, timestamp: 10 },
            {
              role: "assistant",
              content: [{ type: "text", text: `Готово!\nMEDIA:${imgFile}\nMEDIA:${secretFile}` }],
              __openclaw: { id: "a1" },
              timestamp: 20,
            },
          ],
        };
      }
      return { ok: true };
    },
  };

  const { server } = createChatApiServer({
    gateway: mockGateway,
    openclawConfig: {
      bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "332387588" } } }],
      channels: { telegram: { accounts: { default: { botToken: "123:FAKE" } } } },
    },
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore,
    mediaOpts: { openclawDir: tmp, userBase: path.join(tmp, "user-repos") },
    vmOpts: { userBase: path.join(tmp, "user-repos") },
    fetchImpl: mockFetch,
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrs = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": "332387588",
    "content-type": "application/json",
  };

  try {
    // Creating a new dialog creates a real Telegram DM topic
    const createRes = await fetch(`${base}/app/api/sessions`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ title: "Синхронизированный диалог" }),
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.telegramCreated, true);
    assert.equal(created.session.source, "telegram");
    assert.equal(created.session.key, "agent:admin:telegram:direct:332387588:thread:332387588:555777");
    assert.ok(tgCalls.some((c) => c.url.includes("/createForumTopic")));

    // History strips MEDIA: lines, attaches allowed image, blocks openclaw.json
    const histRes = await fetch(
      `${base}/app/api/sessions/history?key=${encodeURIComponent(created.session.key)}`,
      { headers: hdrs }
    );
    assert.equal(histRes.status, 200);
    const hist = await histRes.json();
    assert.equal(hist.messages.length, 2);
    assert.equal(hist.messages[1].text, "Готово!");
    assert.equal(hist.messages[1].files.length, 1);
    assert.equal(hist.messages[1].files[0].name, "steins-gate.png");
    assert.equal(hist.messages[1].files[0].kind, "image");

    // Owner can download the image
    const mediaRes = await fetch(`${base}${hist.messages[1].files[0].url}`, { headers: hdrs });
    assert.equal(mediaRes.status, 200);
    assert.equal(mediaRes.headers.get("content-type"), "image/png");

    // Different user cannot access owner's media token
    const otherRes = await fetch(`${base}${hist.messages[1].files[0].url}`, {
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "1127143625" },
    });
    assert.equal(otherRes.status, 404);

    // Mirrored external media artifact is stored under noproject/<date>/ (not artifacts/)
    await new Promise((r) => setTimeout(r, 80));
    const artList = await (await fetch(`${base}/app/api/artifacts`, { headers: hdrs })).json();
    assert.equal(artList.items.length, 1);
    assert.match(artList.items[0].relPath, /^noproject\/\d{4}-\d{2}-\d{2}\/steins-gate\.png$/);
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("admin API enforces RBAC, manages Telegram contacts, separate server exec right, and login codes", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-admin-"));
  const cfgPath = path.join(tmp, "openclaw.json");
  const openclawConfig = {
    agents: {
      defaults: { model: { primary: "openai/gpt-6.2-astra" }, workspace: path.join(tmp, "ws") },
      entries: {
        main: { name: "Users", workspace: path.join(tmp, "ws") },
        admin: { name: "Admin", workspace: path.join(tmp, "ws-admin") },
      },
    },
    bindings: [
      { type: "route", agentId: "admin", match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: "364441410" } } },
      { type: "route", agentId: "main", match: { channel: "telegram", accountId: "default" } },
    ],
    channels: {
      telegram: {
        allowFrom: ["364441410", "1127143625"],
        accounts: { default: { botToken: "123:FAKE" } },
      },
    },
  };
  await fs.writeFile(cfgPath, JSON.stringify(openclawConfig, null, 2));

  let sentCode = "";
  const mockFetch = async (_url, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const m = String(body.text || "").match(/<code>(\d{6})<\/code>/);
    if (m) sentCode = m[1];
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 500 } }) };
  };

  const { server } = createChatApiServer({
    gateway: { ready: true, async request() { return { ok: true }; } },
    openclawConfig,
    openclawConfigPath: cfgPath,
    openclawDir: tmp,
    adminMetaPath: path.join(tmp, "admin-meta.json"),
    adminTokensPath: path.join(tmp, "admin-tokens.json"),
    vmOpts: { userBase: path.join(tmp, "user-repos") },
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore: new StateStore(null),
    fetchImpl: mockFetch,
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHdrs = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "364441410", "content-type": "application/json" };
  const userHdrs = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "1127143625", "content-type": "application/json" };

  try {
    // Non-admin is strictly blocked
    const blocked = await fetch(`${base}/admin/api/users`, { headers: userHdrs });
    assert.equal(blocked.status, 403);

    // Admin login code flow
    const reqCode = await fetch(`${base}/admin/auth/request-code`, {
      method: "POST",
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "content-type": "application/json" },
      body: JSON.stringify({ target: "364441410" }),
    });
    assert.equal(reqCode.status, 200);
    assert.match(sentCode, /^\d{6}$/);

    const verCode = await fetch(`${base}/admin/auth/verify-code`, {
      method: "POST",
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "content-type": "application/json" },
      body: JSON.stringify({ target: "364441410", code: sentCode }),
    });
    assert.equal(verCode.status, 200);
    assert.equal((await verCode.json()).owner, "364441410");

    // Admin token issue + password login flow
    const tokIssue = await fetch(`${base}/admin/api/tokens/issue`, {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ id: "364441410" }),
    });
    assert.equal(tokIssue.status, 200);
    const issued = await tokIssue.json();
    assert.match(issued.token, /^ka_[0-9a-f]{40}$/);

    const tokLogin = await fetch(`${base}/admin/auth/login-token`, {
      method: "POST",
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "content-type": "application/json" },
      body: JSON.stringify({ token: issued.token }),
    });
    assert.equal(tokLogin.status, 200);
    assert.equal((await tokLogin.json()).owner, "364441410");

    const badTok = await fetch(`${base}/admin/auth/login-token`, {
      method: "POST",
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "content-type": "application/json" },
      body: JSON.stringify({ token: "ka_wrong_token_000000" }),
    });
    assert.equal(badTok.status, 401);

    // Add new Telegram contact with separate server exec right (not admin!)
    const addRes = await fetch(`${base}/admin/api/users/upsert`, {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ id: "99887766", note: "Dev Friend", allowed: true, admin: false, exec: true }),
    });
    assert.equal(addRes.status, 200);
    const added = await addRes.json();
    const u99 = added.users.find((u) => u.id === "99887766");
    assert.ok(u99 && u99.allowed && !u99.admin && u99.exec && u99.agentId === "exec");

    // Verify openclaw.json persisted separate exec agent, main tool deny, and commands.allowFrom.telegram
    const persisted = JSON.parse(await fs.readFile(cfgPath, "utf8"));
    assert.ok(persisted.channels.telegram.allowFrom.includes("99887766"));
    assert.ok(persisted.commands.allowFrom.telegram.includes("99887766"));
    assert.ok(persisted.agents.entries.main.tools.deny.includes("exec"));
    assert.ok(persisted.agents.entries.exec && !persisted.agents.entries.exec.tools?.deny);

    // Prevent self-removal
    const selfDel = await fetch(`${base}/admin/api/users/remove`, {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ id: "364441410" }),
    });
    assert.equal(selfDel.status, 400);

    // Remove added user cleanly
    const delRes = await fetch(`${base}/admin/api/users/remove`, {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ id: "99887766" }),
    });
    assert.equal(delRes.status, 200);
    const persisted2 = JSON.parse(await fs.readFile(cfgPath, "utf8"));
    assert.ok(!persisted2.channels.telegram.allowFrom.includes("99887766"));
    assert.ok(!persisted2.commands.allowFrom.telegram.includes("99887766"));
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("24h login codes: issue, redeem, regenerate invalidates old, expiry returns 410", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-codes-"));
  let now = 1_700_000_000_000;
  const { server } = createChatApiServer({
    gateway: { ready: true, async request() { return { ok: true }; } },
    openclawConfig: { channels: { telegram: { allowFrom: ["364441410"] } } },
    loginCodesPath: path.join(tmp, "login-codes.json"),
    loginCodeTtlMs: 24 * 60 * 60 * 1000,
    vmOpts: { userBase: path.join(tmp, "user-repos") },
    clock: () => now,
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore: new StateStore(null),
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrs = { "x-amadeus-internal-key": INTERNAL_KEY, "content-type": "application/json" };

  try {
    // Issue first code
    const r1 = await fetch(`${base}/internal/login-code/issue`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ owner: "364441410", topic: 12 }),
    });
    assert.equal(r1.status, 200);
    const c1 = await r1.json();
    assert.match(c1.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const embeddedTs = decodeLoginCodeTimestamp(c1.code);
    assert.ok(embeddedTs !== null && Math.abs(now - embeddedTs) <= 5 * 60 * 1000);

    // Regenerate -> second code revokes first
    const r2 = await fetch(`${base}/internal/login-code/issue`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ owner: "364441410", topic: 12 }),
    });
    const c2 = await r2.json();
    assert.notEqual(c1.code, c2.code);

    const oldTry = await fetch(`${base}/internal/login-code/redeem`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ code: c1.code }),
    });
    assert.equal(oldTry.status, 410);

    // Valid redeem (lowercase, without hyphen)
    const okTry = await fetch(`${base}/internal/login-code/redeem`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ code: c2.code.replace("-", " ").toLowerCase() }),
    });
    assert.equal(okTry.status, 200);
    const okJson = await okTry.json();
    assert.equal(okJson.owner, "364441410");
    assert.equal(okJson.topic, 12);

    // Issue third code and advance clock > 24h -> 410 expired
    const r3 = await fetch(`${base}/internal/login-code/issue`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ owner: "364441410", topic: 0 }),
    });
    const c3 = await r3.json();
    now += 24 * 60 * 60 * 1000 + 1000;
    const expTry = await fetch(`${base}/internal/login-code/redeem`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ code: c3.code }),
    });
    assert.equal(expTry.status, 410);
    assert.match((await expTry.json()).error, /устарел/i);

    // Unknown/wrong code -> 410 "Код устарел"
    const badTry = await fetch(`${base}/internal/login-code/redeem`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ code: "ZZZZ-ZZZZ" }),
    });
    assert.equal(badTry.status, 410);
    assert.match((await badTry.json()).error, /устарел/i);
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("per-user storage quota, chunked upload, attachments send, storage explorer, and artifacts", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-storage-"));
  const userBase = path.join(tmp, "user-repos");
  const cfgPath = path.join(tmp, "openclaw.json");
  const openclawConfig = {
    bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } }],
    channels: { telegram: { allowFrom: ["364441410"] } },
  };
  await fs.writeFile(cfgPath, JSON.stringify(openclawConfig));

  let lastChatSendParams = null;
  const { server } = createChatApiServer({
    gateway: {
      ready: true,
      async request(method, params) {
        if (method === "chat.send") {
          lastChatSendParams = params;
          return { ok: true, runId: "run-att-1", status: "accepted" };
        }
        return { ok: true };
      },
    },
    openclawConfig,
    openclawConfigPath: cfgPath,
    openclawDir: tmp,
    adminMetaPath: path.join(tmp, "admin-users.json"),
    artifactsPath: path.join(tmp, "artifacts.json"),
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore: new StateStore(path.join(tmp, "state.json")),
    vmOpts: { userBase },
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrs = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": "364441410",
    "content-type": "application/json",
  };

  try {
    // 1. Update user quota via Kurisu Admin (e.g. 50 MB)
    const qRes = await fetch(`${base}/admin/api/users/upsert`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ id: "364441410", quotaMb: 50 }),
    });
    assert.equal(qRes.status, 200);
    const qJson = await qRes.json();
    const meUser = qJson.users.find((u) => u.id === "364441410");
    assert.equal(meUser.storage.quotaBytes, 50 * 1024 * 1024);

    // 2. Reject upload exceeding quota
    const overRes = await fetch(`${base}/app/api/storage/upload/init`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ filename: "huge.bin", totalSize: 60 * 1024 * 1024 }),
    });
    assert.equal(overRes.status, 413);

    // 3. Chunked upload of a text file into personal storage
    const initRes = await fetch(`${base}/app/api/storage/upload/init`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ filename: "notes.txt", totalSize: 11, mime: "text/plain" }),
    });
    assert.equal(initRes.status, 200);
    const { uploadId } = await initRes.json();

    const c1 = await fetch(`${base}/app/api/storage/upload/chunk?uploadId=${uploadId}`, {
      method: "POST",
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "364441410", "content-type": "application/octet-stream" },
      body: Buffer.from("hello "),
    });
    assert.equal(c1.status, 200);

    const c2 = await fetch(`${base}/app/api/storage/upload/chunk?uploadId=${uploadId}`, {
      method: "POST",
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "364441410", "content-type": "application/octet-stream" },
      body: Buffer.from("world"),
    });
    assert.equal(c2.status, 200);

    const finRes = await fetch(`${base}/app/api/storage/upload/finish`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ uploadId, sessionKey: "agent:admin:amadeus:direct:364441410:proj-1", sessionTitle: "Тест" }),
    });
    assert.equal(finRes.status, 200);
    const finJson = await finRes.json();
    assert.equal(finJson.file.size, 11);
    assert.equal(finJson.usage.usedBytes, 11);

    // 4. Send message with ONLY attachment (empty text) -> passes OpenClaw attachments
    const sendRes = await fetch(`${base}/app/api/sessions/send`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        sessionKey: "agent:admin:amadeus:direct:364441410:proj-1",
        message: "",
        attachments: [{ relPath: finJson.file.relPath, mime: "text/plain" }],
      }),
    });
    assert.equal(sendRes.status, 200);
    assert.equal(lastChatSendParams.attachments.length, 1);
    assert.equal(Buffer.from(lastChatSendParams.attachments[0].content, "base64").toString("utf8"), "hello world");

    // 5. Storage explorer lists uploads dir with recursive size = 11
    const stList = await fetch(`${base}/app/api/storage/list?path=.`, { headers: hdrs });
    assert.equal(stList.status, 200);
    const stJson = await stList.json();
    const upDir = stJson.dirs.find((d) => d.name === "uploads");
    assert.ok(upDir && upDir.size === 11 && upDir.fileCount === 1);

    // 6. Artifacts gallery lists our cloud artifact and deletes it cleanly
    const artRes = await fetch(`${base}/app/api/artifacts`, { headers: hdrs });
    const artJson = await artRes.json();
    assert.equal(artJson.items.length, 1);
    assert.equal(artJson.items[0].source, "cloud");

    const delArt = await fetch(`${base}/app/api/artifacts/delete`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ id: artJson.items[0].id }),
    });
    assert.equal(delArt.status, 200);
    assert.equal((await delArt.json()).usage.usedBytes, 0);
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("unified Telegram login (username/@/t.me/ID) and admin DM access request approve/deny", async () => {
  assert.equal(parseTelegramInput("@Cirocular_Now").username, "@Cirocular_Now");
  assert.equal(parseTelegramInput("cirocular_now").username, "@cirocular_now");
  assert.equal(parseTelegramInput("https://t.me/Cirocular_Now/").username, "@Cirocular_Now");
  assert.equal(parseTelegramInput("1127143625").id, "1127143625");
  assert.equal(parseTelegramInput("not valid!").kind, "invalid");

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-unified-auth-"));
  const cfgPath = path.join(tmp, "openclaw.json");
  const metaPath = path.join(tmp, "admin-users.json");
  const openclawConfig = {
    bindings: [
      { type: "route", agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } },
    ],
    channels: {
      telegram: {
        allowFrom: ["364441410", "1127143625"],
        accounts: { default: { botToken: "123:FAKE" } },
      },
    },
  };
  await fs.writeFile(cfgPath, JSON.stringify(openclawConfig, null, 2));
  await fs.writeFile(metaPath, JSON.stringify({ "1127143625": { username: "@Cirocular_Now" }, "364441410": { username: "@amamanka" } }));

  let now = 1_700_000_000_000;
  const tgCalls = [];
  const mockFetch = async (url, init) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    tgCalls.push({ url, body });
    if (url.includes("/getChat")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { username: "amamanka" } }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 800 + tgCalls.length } }) };
  };

  const { server } = createChatApiServer({
    gateway: { ready: true, async request() { return { ok: true }; } },
    openclawConfig,
    openclawConfigPath: cfgPath,
    openclawDir: tmp,
    adminMetaPath: metaPath,
    loginCodesPath: path.join(tmp, "login-codes.json"),
    accessRequestsPath: path.join(tmp, "access-requests.json"),
    vmOpts: { userBase: path.join(tmp, "user-repos") },
    clock: () => now,
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore: new StateStore(null),
    fetchImpl: mockFetch,
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrs = { "x-amadeus-internal-key": INTERNAL_KEY, "content-type": "application/json" };

  try {
    // 1. Known user logs in via bare username without @ -> bot sends code in DM -> redeem works
    const rc1 = await fetch(`${base}/app/auth/request-code`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ target: "cirocular_now" }),
    });
    assert.equal(rc1.status, 200);
    const dm1 = tgCalls.find((c) => c.url.includes("/sendMessage") && c.body.chat_id === "1127143625");
    assert.ok(dm1, "should DM code to user");
    const codeMatch = dm1.body.text.match(/<code>([A-Z2-9]{4}-[A-Z2-9]{4})<\/code>/);
    assert.ok(codeMatch);

    const red1 = await fetch(`${base}/internal/login-code/redeem`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ code: codeMatch[1] }),
    });
    assert.equal(red1.status, 200);
    assert.equal((await red1.json()).owner, "1127143625");

    // 2. Unknown numeric Telegram ID -> 404 with canRequestAccess: true
    const rc2 = await fetch(`${base}/app/auth/request-code`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ target: "555666777" }),
    });
    assert.equal(rc2.status, 404);
    const rc2j = await rc2.json();
    assert.equal(rc2j.canRequestAccess, true);

    // 3. Unknown user clicks "попросить доступ у админов" -> bot notifies admin with inline approve/deny buttons
    const ra1 = await fetch(`${base}/app/auth/request-access`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ target: "555666777" }),
    });
    assert.equal(ra1.status, 200);
    const ra1j = await ra1.json();
    assert.match(ra1j.id, /^req_/);
    const adminDm = tgCalls.find(
      (c) => c.url.includes("/sendMessage") && c.body.chat_id === "364441410" && c.body.reply_markup
    );
    assert.ok(adminDm, "admin should receive inline approval card");
    assert.equal(adminDm.body.reply_markup.inline_keyboard[0][0].callback_data, `amadeus:acc:approve:${ra1j.id}`);

    // 4. Admin approves -> user is added to allowFrom, admin card is edited, user is notified, and user can now request code!
    const res1 = await fetch(`${base}/internal/access-request/resolve`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ id: ra1j.id, decision: "approve", actorOwner: "364441410" }),
    });
    assert.equal(res1.status, 200);
    assert.equal((await res1.json()).status, "approved");
    assert.ok(tgCalls.some((c) => c.url.includes("/editMessageText") && c.body.chat_id === "364441410"));
    assert.ok(tgCalls.some((c) => c.url.includes("/sendMessage") && c.body.chat_id === "555666777"));

    now += 20_000;
    const rc3 = await fetch(`${base}/app/auth/request-code`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ target: "555666777" }),
    });
    assert.equal(rc3.status, 200);
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("AGY CLI ACP backend: permission gate, models, plan/update_steps, ask_question, artifacts, images & schedule timers", async () => {
  const prevSandbox = process.env.AMADEUS_SANDBOX;
  process.env.AMADEUS_SANDBOX = "0";
  const parsedModels = parseAgyModelsOutput(
    "gemini-4-neon-low\tGemini 4 Neon (Low)\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n"
  );
  assert.equal(parsedModels.length, 2);
  assert.equal(parsedModels[0].id, "agy/gemini-4-neon");
  assert.deepEqual(parsedModels[0].thinkingOptions, ["low", "high"]);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-agy-"));
  const cfgPath = path.join(tmp, "openclaw.json");
  const metaPath = path.join(tmp, "admin-users.json");
  const brainDir = path.join(tmp, "brain", "conv-1");
  const sysGenDir = path.join(brainDir, ".system_generated");
  await fs.mkdir(sysGenDir, { recursive: true });
  const sampleArtifactPath = path.join(brainDir, "report.md");
  const sampleImgPath = path.join(brainDir, "art.png");
  const blockedLogPath = path.join(sysGenDir, "transcript.jsonl");
  await fs.writeFile(sampleArtifactPath, "# Отчёт\n\n> [!TIP]\n> Всё работает!");
  await fs.writeFile(sampleImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  await fs.writeFile(blockedLogPath, '{"secret":true}\n');

  const mockBin = path.join(tmp, "mock-agy.mjs");
  await fs.writeFile(
    mockBin,
    `#!${process.execPath}
import readline from "node:readline";
const ART_PATH = ${JSON.stringify(sampleArtifactPath)};
const IMG_PATH = ${JSON.stringify(sampleImgPath)};
if (process.argv[2] === "models") {
  process.stdout.write("gemini-4-neon-high\\tGemini 4 Neon (High)\\nclaude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n");
  process.exit(0);
}
if (process.argv[2] === "-p" && process.argv[3] === "/usage") {
  process.stdout.write("Gemini Models\\tWeekly Limit Remaining\\t93%\\t2026-12-08T14:20:38Z\\nGemini Models\\tFive Hour Limit Remaining\\t89%\\t2026-12-02T00:20:38Z\\n");
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === "session/new") {
    out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "acp-sess-1" } });
  } else if (m.method === "session/set_model") {
    out({ jsonrpc: "2.0", id: m.id, result: {} });
  } else if (m.method === "session/prompt") {
    const sid = m.params.sessionId;
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "t0", name: "view_file", status: "in_progress", args: {} } } });
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "plan", entries: [{ status: "completed", content: "Проверить" }, { status: "in_progress", content: "Спросить" }] } } });
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "w1", name: "write_file", status: "completed", args: { Path: ART_PATH, ArtifactMetadata: { Summary: "Сводка" } } } } });
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "s1", name: "schedule", status: "completed", args: { DurationSeconds: 1, Prompt: "Напомнить" } } } });
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "tool_call", toolCallId: "q1", name: "ask_question", status: "pending", args: { questions: [{ question: "Выбери цвет", is_multi_select: false, options: ["Красный", "Синий"] }] } } } });
    out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Привет **из AGY**!\\n\\n![art](" + IMG_PATH + ")" } } } });
    out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    // Simulate a scheduled timer firing asynchronously after the turn completed!
    setTimeout(() => {
      out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "⏰ Напоминание: пора на перерыв!" } } } });
    }, 100);
  }
});
`,
    { mode: 0o755 }
  );

  const openclawConfig = {
    bindings: [{ type: "route", agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } }],
    channels: { telegram: { allowFrom: ["364441410", "1127143625"] } },
  };
  await fs.writeFile(cfgPath, JSON.stringify(openclawConfig));
  await fs.writeFile(metaPath, JSON.stringify({ "364441410": { agy: true } }));

  const { server } = createChatApiServer({
    gateway: {
      ready: true,
      async request(m) {
        if (m === "models.list") return { models: [] };
        if (m === "sessions.list") return { sessions: [] };
        if (m === "usage.status") {
          return {
            updatedAt: Date.now(),
            providers: [{ provider: "openai", displayName: "OpenAI", plan: "prolite", windows: [{ label: "168h", usedPercent: 42, resetAt: Date.now() + 3600_000 }] }],
          };
        }
        return { ok: true };
      },
    },
    openclawConfig,
    openclawConfigPath: cfgPath,
    openclawDir: tmp,
    adminMetaPath: metaPath,
    agySessionsPath: path.join(tmp, "agy-sessions.json"),
    selfChatPath: path.join(tmp, "self-chat.json"),
    agyOpts: { agyBin: mockBin, bgDebounceMs: 120 },
    vmOpts: { userBase: path.join(tmp, "user-repos") },
    mediaOpts: { agyBrainDir: path.join(tmp, "brain") },
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore: new StateStore(path.join(tmp, "state.json")),
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHdrs = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "364441410", "content-type": "application/json" };
  const otherHdrs = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "1127143625", "content-type": "application/json" };

  try {
    // User without agy flag is strictly blocked from creating AGY sessions and does NOT see AGY models
    const blockedCreate = await fetch(`${base}/app/api/sessions`, {
      method: "POST",
      headers: otherHdrs,
      body: JSON.stringify({ title: "Нет доступа", engine: "agy" }),
    });
    assert.equal(blockedCreate.status, 403);
    const otherModels = await (await fetch(`${base}/app/api/models`, { headers: otherHdrs })).json();
    assert.equal(otherModels.models.length, 0);

    // Authorized user sees AGY models and creates AGY session
    const myModels = await (await fetch(`${base}/app/api/models`, { headers: adminHdrs })).json();
    assert.ok(myModels.models.some((m) => m.id === "agy/gemini-4-neon"));

    const created = await (
      await fetch(`${base}/app/api/sessions`, {
        method: "POST",
        headers: adminHdrs,
        body: JSON.stringify({ title: "Тест AGY", engine: "agy" }),
      })
    ).json();
    assert.equal(created.session.source, "agy");
    const key = created.session.key;

    // Send turn -> ACP streams text, captures native ACP plan, artifact, image, ask_question & scheduled wakeup
    const sendRes = await fetch(`${base}/app/api/sessions/send`, {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ sessionKey: key, message: "Скажи привет" }),
    });
    assert.equal(sendRes.status, 200);

    await new Promise((r) => setTimeout(r, 550));
    const hist = await (
      await fetch(`${base}/app/api/sessions/history?key=${encodeURIComponent(key)}`, { headers: adminHdrs })
    ).json();
    assert.equal(hist.messages.length, 3, "should include user, assistant reply, and unsolicited scheduled reminder");
    assert.equal(hist.messages[0].text, "Скажи привет");
    assert.ok(hist.messages[1].text.includes("Привет **из AGY**!"));
    assert.ok(hist.messages[1].tools.includes("view_file"));
    assert.equal(hist.messages[1].steps.length, 2);
    assert.equal(hist.messages[1].steps[0].status, "done");
    assert.equal(hist.messages[1].files?.length, 1);
    assert.equal(hist.messages[1].files[0].kind, "image");
    assert.equal(hist.messages[1].artifacts?.length, 1);
    assert.equal(hist.messages[1].artifacts[0].name, "report.md");
    assert.equal(hist.pendingQuestion?.questions?.[0]?.question, "Выбери цвет");
    assert.deepEqual(hist.pendingQuestion?.questions?.[0]?.options, ["Красный", "Синий"]);
    assert.equal(hist.messages[2].text, "⏰ Напоминание: пора на перерыв!");

    // Artifact text endpoint reads allowed .md artifact and blocks .system_generated logs
    const artOk = await fetch(`${base}/app/api/artifact-text?path=${encodeURIComponent(sampleArtifactPath)}`, { headers: adminHdrs });
    assert.equal(artOk.status, 200);
    assert.ok((await artOk.json()).content.includes("[!TIP]"));

    const artBlocked = await fetch(`${base}/app/api/artifact-text?path=${encodeURIComponent(blockedLogPath)}`, { headers: adminHdrs });
    assert.equal(artBlocked.status, 404);

    // AGY generated image & .md artifact are automatically mirrored into /app/api/artifacts gallery
    const agyArts = await (await fetch(`${base}/app/api/artifacts`, { headers: adminHdrs })).json();
    assert.ok(agyArts.items.some((a) => a.name === "art.png" && a.kind === "image" && a.sessionKey === key));
    assert.ok(agyArts.items.some((a) => a.name === "report.md" && a.kind === "file" && a.sessionKey === key));

    // Limits endpoint returns Codex + AGY quotas + personal usage for AGY-enabled user, and hides AGY for others
    const limAdmin = await (await fetch(`${base}/app/api/limits`, { headers: adminHdrs })).json();
    assert.equal(limAdmin.codex.ok, true);
    assert.equal(limAdmin.codex.providers[0].windows[0].remainingPercent, 58);
    assert.equal(limAdmin.agy.enabled, true);
    assert.equal(limAdmin.agy.ok, true);
    assert.equal(limAdmin.agy.items[0].remainingPercent, 93);
    assert.equal(limAdmin.personal.agySessionsCount, 1);

    const limOther = await (await fetch(`${base}/app/api/limits`, { headers: otherHdrs })).json();
    assert.equal(limOther.codex.ok, true);
    assert.equal(limOther.agy.enabled, false);
    assert.equal(limOther.agy.items.length, 0);

    // Self-chat: personal cross-device scratchpad with strict owner isolation and no AI replies
    const scSend = await fetch(`${base}/app/api/sessions/send`, {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ sessionKey: "self:364441410", message: "Заметка для всех устройств" }),
    });
    assert.equal(scSend.status, 200);
    const scSendJson = await scSend.json();
    assert.equal(scSendJson.engine, "self");
    assert.ok(scSendJson.message.entryId);

    const scBlocked = await fetch(`${base}/app/api/sessions/history?key=self:364441410`, { headers: otherHdrs });
    assert.equal(scBlocked.status, 403);

    const scHist = await (await fetch(`${base}/app/api/sessions/history?key=self:364441410`, { headers: adminHdrs })).json();
    assert.equal(scHist.messages.length, 1);
    assert.equal(scHist.messages[0].text, "Заметка для всех устройств");

    const scEdit = await fetch(`${base}/app/api/selfchat/edit`, {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ entryId: scSendJson.message.entryId, text: "Обновлённая заметка" }),
    });
    assert.equal(scEdit.status, 200);
    const scEditJson = await scEdit.json();
    assert.equal(scEditJson.message.text, "Обновлённая заметка");
    assert.ok(scEditJson.message.editedAt > 0);
    const scEditOther = await fetch(`${base}/app/api/selfchat/edit`, {
      method: "POST",
      headers: otherHdrs,
      body: JSON.stringify({ entryId: scSendJson.message.entryId, text: "Чужая правка" }),
    });
    assert.equal(scEditOther.status, 404);

    // Forward a message from another dialog into self-chat with origin backlink
    const scFwd = await fetch(`${base}/app/api/selfchat/forward`, {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({
        text: "Важный вывод из AGY",
        origin: { sessionKey: key, sessionTitle: "AGY тест", entryId: "e-agy-1", role: "assistant", timestamp: 12345 },
      }),
    });
    assert.equal(scFwd.status, 200);
    const scFwdJson = await scFwd.json();
    assert.equal(scFwdJson.message.origin?.sessionKey, key);
    assert.equal(scFwdJson.message.origin?.entryId, "e-agy-1");
    assert.equal(scFwdJson.message.origin?.role, "assistant");

    const scFwdOther = await fetch(`${base}/app/api/selfchat/forward`, {
      method: "POST",
      headers: otherHdrs,
      body: JSON.stringify({ text: "Чужой форвард", origin: { sessionKey: key } }),
    });
    assert.equal(scFwdOther.status, 403);

    const scDel = await fetch(`${base}/app/api/selfchat/delete`, {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ entryId: scSendJson.message.entryId }),
    });
    assert.equal(scDel.status, 200);
    await fetch(`${base}/app/api/selfchat/delete`, {
      method: "POST",
      headers: adminHdrs,
      body: JSON.stringify({ entryId: scFwdJson.message.entryId }),
    });
    const scHistAfter = await (await fetch(`${base}/app/api/sessions/history?key=self:364441410`, { headers: adminHdrs })).json();
    assert.equal(scHistAfter.messages.length, 0);
  } finally {
    if (prevSandbox === undefined) delete process.env.AMADEUS_SANDBOX;
    else process.env.AMADEUS_SANDBOX = prevSandbox;
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("multi-device /app/api/me, cross-device workspace binding, cache-busted HTML & module serving", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-multidev-"));
  const stateStore = new StateStore(path.join(tmp, "state.json"));
  const distDir = path.join(tmp, "dist");
  await fs.mkdir(distDir, { recursive: true });
  await fs.writeFile(path.join(distDir, "KurisuConnect.exe"), Buffer.from("MZ-FAKE-EXE"));

  let pilotCalls = 0;
  let sentOutgoing = "";
  const mockGateway = {
    ready: true,
    async request(method, params) {
      if (method === "chat.send") {
        sentOutgoing = params.message;
        return { ok: true, runId: "run-md-1", status: "accepted" };
      }
      return { ok: true };
    },
  };

  const { server } = createChatApiServer({
    gateway: mockGateway,
    openclawConfig: {
      bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } }],
    },
    internalKey: INTERNAL_KEY,
    stateStore,
    distRoot: distDir,
    pilot: async (payload) => {
      pilotCalls++;
      if (payload.action === "devices") {
        return {
          devices: [
            { id: "dev-work-1", binding: "bind-work", label: "DESKTOP-WORK", shares: [{ name: "kurisu-repo" }] },
            { id: "dev-mac-2", binding: "bind-mac", label: "MacBook-Pro", shares: [{ name: "notes" }] },
          ],
        };
      }
      if (payload.action === "bindings") {
        return {
          bindings: [
            { id: "bind-work", label: "DESKTOP-WORK" },
            { id: "bind-mac", label: "MacBook-Pro" },
            { id: "bind-home", label: "HOME-PC" },
          ],
        };
      }
      return { ok: true };
    },
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrs = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": "364441410",
    "content-type": "application/json",
  };

  try {
    // 1. Unified multi-device /app/api/me + desktopLatestVersion + 3s cache
    const me1 = await (await fetch(`${base}/app/api/me`, { headers: hdrs })).json();
    assert.equal(me1.desktopLatestVersion, "2.1.0");
    assert.equal(me1.devices.length, 3);
    assert.equal(me1.devices.filter((d) => d.online).length, 2);
    assert.equal(me1.devices.find((d) => d.bindingId === "bind-work")?.folderName, "kurisu-repo");
    assert.equal(me1.devices.find((d) => d.bindingId === "bind-home")?.online, false);
    const callsAfterFirst = pilotCalls;
    await fetch(`${base}/app/api/me`, { headers: hdrs });
    assert.equal(pilotCalls, callsAfterFirst, "second /app/api/me within 3s should use pilotCache");

    // 2. Cross-device remote workspace binding (without localPath!) + prompt hint
    const sk = "agent:admin:amadeus:direct:364441410:proj-remote";
    stateStore.upsertSession(sk, { owner: "364441410", title: "Remote Work" });
    const wsRes = await fetch(`${base}/app/api/sessions/workspace`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        sessionKey: sk,
        mode: "pc",
        bindingId: "bind-work",
        deviceId: "dev-work-1",
        deviceLabel: "DESKTOP-WORK",
        name: "kurisu-repo",
      }),
    });
    assert.equal(wsRes.status, 200);
    const wsJson = await wsRes.json();
    assert.equal(wsJson.workspace.bindingId, "bind-work");
    assert.equal(wsJson.workspace.deviceLabel, "DESKTOP-WORK");

    const sendRes = await fetch(`${base}/app/api/sessions/send`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: sk, message: "Посмотри файлы" }),
    });
    assert.equal(sendRes.status, 200);
    assert.match(sentOutgoing, /on device "DESKTOP-WORK"/);

    // 3. Cache-busted index.html & ES module serving
    const html = await (await fetch(`${base}/app/`)).text();
    assert.match(html, /\/app\/app\.js\?v=[a-z0-9]+/);
    assert.match(html, /\/app\/styles\.css\?v=[a-z0-9]+/);

    const modRes = await fetch(`${base}/app/modules/formatters.js`);
    assert.equal(modRes.status, 200);
    assert.match(await modRes.text(), /export function isDesktopOutdated/);

    // 4. Desktop installer streaming endpoint
    const instRes = await fetch(`${base}/app/api/desktop-installer?platform=windows`, { headers: hdrs });
    assert.equal(instRes.status, 200);
    assert.equal(await instRes.text(), "MZ-FAKE-EXE");

    // 5. Desktop version comparison helper
    const { compareSemver, isDesktopOutdated } = await import("./public/modules/formatters.js");
    assert.equal(compareSemver("2.0.9", "2.1.0"), -1);
    assert.equal(compareSemver("2.1.0", "2.1.0"), 0);
    assert.equal(compareSemver("2.2.0", "2.1.0"), 1);
    assert.equal(isDesktopOutdated({ desktopVersion: "", me: { desktopLatestVersion: "2.1.0" } }, true), true);
    assert.equal(isDesktopOutdated({ desktopVersion: "2.0.5", me: { desktopLatestVersion: "2.1.0" } }, true), true);
    assert.equal(isDesktopOutdated({ desktopVersion: "2.1.0", me: { desktopLatestVersion: "2.1.0" } }, true), false);
    assert.equal(isDesktopOutdated({ desktopVersion: "", me: { desktopLatestVersion: "2.1.0" } }, false), false);

    // 6. Verify markdown extractExplorerLinks works cleanly with no global state (non-PC / Telegram chats)
    const mdSrc = await fs.readFile(new URL("./public/modules/markdown.js", import.meta.url), "utf8");
    assert.ok(!/\bstate\./.test(mdSrc), "markdown.js must not reference undefined global state");
    const msgSrc = await fs.readFile(new URL("./public/modules/messages.js", import.meta.url), "utf8");
    assert.ok(!/\bopenStorageAt\b|\bopenLocalInExplorer\b/.test(msgSrc), "messages.js must not call undefined helpers");

    // 7. Deleted files referenced in messages return { missing: true, name } while blocked paths stay null
    const { createMediaStore } = await import("./media-store.mjs");
    const ms = createMediaStore({ openclawDir: path.join(tmp, "oc"), userBase: path.join(tmp, "user-repos") });
    const missingAllowed = ms.registerFile("364441410", "admin", path.join(tmp, "user-repos", "364441410", "deleted-photo.png"), {
      includeMissing: true,
    });
    assert.equal(missingAllowed?.missing, true);
    assert.equal(missingAllowed?.name, "deleted-photo.png");
    const missingOtherUser = ms.registerFile("364441410", "admin", path.join(tmp, "user-repos", "999999999", "secret.png"), {
      includeMissing: true,
    });
    assert.equal(missingOtherUser, null);
    const missingBlocked = ms.registerFile("364441410", "admin", "/etc/shadow", { includeMissing: true });
    assert.equal(missingBlocked, null);
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("subagents (all 3 stages): native discovery, presets/spawn/follow-up/abort/cap, and OpenClaw<->AGY delegate", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-subagents-"));
  const stateStore = new StateStore(path.join(tmp, "state.json"));
  const sentToGateway = [];
  let handleEvtRef = null;

  const mockGateway = {
    ready: true,
    async request(method, params) {
      if (method === "sessions.list") {
        return {
          sessions: [
            { key: "agent:admin:telegram:direct:364441410:thread:364441410:10", updatedAt: 500 },
            {
              key: "agent:admin:subagent:native-1",
              spawnedBy: "agent:admin:telegram:direct:364441410:thread:364441410:10",
              label: "нативный воркер",
              updatedAt: 550,
            },
          ],
        };
      }
      if (method === "chat.send") {
        sentToGateway.push(params);
        const runId = params.idempotencyKey || "sub-run-1";
        if (params.message.includes("AUTO_COMPLETE")) {
          setTimeout(() => {
            handleEvtRef?.({
              event: "chat",
              payload: {
                sessionKey: params.sessionKey,
                runId,
                state: "final",
                message: { role: "assistant", content: [{ type: "text", text: "Готово: анализ завершён" }] },
              },
            });
          }, 25);
        }
        return { ok: true, runId, status: "accepted" };
      }
      if (method === "chat.history") {
        return {
          messages: [
            { role: "user", content: [{ type: "text", text: "Проверь код" }], timestamp: 10 },
            { role: "assistant", content: [{ type: "text", text: "Готово: анализ завершён" }], timestamp: 20 },
          ],
        };
      }
      return { ok: true };
    },
  };

  const { server, handleGatewayEvent } = createChatApiServer({
    gateway: mockGateway,
    openclawConfig: {
      bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } }],
    },
    internalKey: INTERNAL_KEY,
    stateStore,
    subagentsPath: path.join(tmp, "subagents.json"),
    pilot: async () => ({ devices: [], bindings: [] }),
  });
  handleEvtRef = handleGatewayEvent;

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrs = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": "364441410",
    "content-type": "application/json",
  };
  const otherHdrs = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": "1127143625",
    "content-type": "application/json",
  };
  const parentKey = "agent:admin:telegram:direct:364441410:thread:364441410:10";

  try {
    // Stage 1: Native OpenClaw :subagent: hidden from sidebar, auto-discovered under parent
    const sessList = await (await fetch(`${base}/app/api/sessions`, { headers: hdrs })).json();
    assert.equal(sessList.sessions.some((s) => s.key.includes(":subagent:")), false);
    const subList1 = await (await fetch(`${base}/app/api/subagents?parentKey=${encodeURIComponent(parentKey)}`, { headers: hdrs })).json();
    assert.equal(subList1.items.length, 1);
    assert.equal(subList1.items[0].native, true);
    assert.equal(subList1.presets.length, 5);

    // Stage 2: Spawn managed subagent (read-only researcher) + live event completion + follow-up + isolation
    const sp1 = await fetch(`${base}/app/api/subagents/spawn`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ parentSessionKey: parentKey, preset: "researcher", engine: "openclaw", prompt: "AUTO_COMPLETE найди баги" }),
    });
    assert.equal(sp1.status, 200);
    const sp1Json = await sp1.json();
    assert.equal(sp1Json.subagent.role, "исследователь");
    assert.equal(sp1Json.subagent.mode, "read-only");
    assert.match(sentToGateway[0].message, /режим read-only/);

    await new Promise((r) => setTimeout(r, 60));
    const histRes = await fetch(`${base}/app/api/subagents/history?id=${encodeURIComponent(sp1Json.subagent.id)}`, { headers: hdrs });
    assert.equal(histRes.status, 200);
    const histJson = await histRes.json();
    assert.equal(histJson.subagent.status, "done");
    assert.equal(histJson.subagent.outputText, "Готово: анализ завершён");

    // Cross-owner isolation: another user cannot read or abort this subagent
    const crossHist = await fetch(`${base}/app/api/subagents/history?id=${encodeURIComponent(sp1Json.subagent.id)}`, { headers: otherHdrs });
    assert.equal(crossHist.status, 404);

    // Follow-up message into completed subagent + abort
    const fu = await fetch(`${base}/app/api/subagents/send`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ id: sp1Json.subagent.id, text: "уточни пункт 2" }),
    });
    assert.equal(fu.status, 200);
    const ab = await fetch(`${base}/app/api/subagents/abort`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ id: sp1Json.subagent.id }),
    });
    assert.equal(ab.status, 200);
    assert.equal((await ab.json()).subagent.status, "aborted");

    // Stage 3: Internal cross-engine delegate endpoint (used by OpenClaw amadeus_subagent tool)
    const delRes = await fetch(`${base}/internal/subagents/delegate`, {
      method: "POST",
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "content-type": "application/json" },
      body: JSON.stringify({
        parentSessionKey: parentKey,
        engine: "openclaw",
        preset: "reviewer",
        prompt: "AUTO_COMPLETE проверь PR",
        wait: true,
        timeoutMs: 5000,
      }),
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.ok, true);
    assert.equal(delJson.subagent.status, "done");
    assert.equal(delJson.subagent.outputText, "Готово: анализ завершён");

    // Concurrency cap: 3 running allowed, 4th returns 429
    const runningIds = [];
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${base}/app/api/subagents/spawn`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({ parentSessionKey: parentKey, preset: "coder", engine: "openclaw", prompt: `долгая задача ${i}` }),
      });
      assert.equal(r.status, 200);
      runningIds.push((await r.json()).subagent.id);
    }
    const overCap = await fetch(`${base}/app/api/subagents/spawn`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ parentSessionKey: parentKey, preset: "coder", engine: "openclaw", prompt: "четвёртая задача" }),
    });
    assert.equal(overCap.status, 429);
    for (const rid of runningIds) {
      await fetch(`${base}/app/api/subagents/delete`, { method: "POST", headers: hdrs, body: JSON.stringify({ id: rid }) });
    }
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("custom projects CRUD, defaults inheritance, move, dissolve vs delete-with-chats, and dialog/project search isolation", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-proj-"));
  const userBase = path.join(tmp, "user-repos");
  await fs.mkdir(path.join(userBase, "364441410", "myproj"), { recursive: true });
  const openclawConfig = {
    agents: { defaults: { model: { primary: "openai/gpt-6.2-astra" }, thinkingDefault: "medium" } },
    bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } }],
    channels: { telegram: { allowFrom: ["364441410", "999111222"] } },
  };
  const deletedKeys = [];
  const patchedCalls = [];
  const histories = new Map();
  const sessList = [];

  const { server } = createChatApiServer({
    gateway: {
      ready: true,
      async request(method, params) {
        if (method === "sessions.list") return { sessions: sessList };
        if (method === "sessions.patch") {
          patchedCalls.push(params);
          return { ok: true };
        }
        if (method === "sessions.delete") {
          deletedKeys.push(params.key);
          return { ok: true };
        }
        if (method === "sessions.compact") {
          patchedCalls.push({ compact: params.key });
          return { ok: true, compacted: true };
        }
        if (method === "chat.history") {
          return { messages: histories.get(params.sessionKey) || [] };
        }
        if (method === "models.list") {
          return {
            models: [
              { id: "gpt-6.2-astra", provider: "openai", name: "GPT 6.2 Astra", reasoning: true, thinkingLevels: ["low", "medium", "high"] },
              { id: "gpt-6.2-sol", provider: "openai", name: "GPT 6.2 Sol", reasoning: true, thinkingLevels: ["low", "high"] },
            ],
          };
        }
        if (method === "usage.status") {
          return {
            updatedAt: Date.now(),
            providers: [{ provider: "openai", displayName: "Codex", plan: "Pro", windows: [{ label: "5h", usedPercent: 25, resetAt: Date.now() + 3600_000 }] }],
          };
        }
        return { ok: true };
      },
    },
    openclawConfig,
    openclawDir: tmp,
    projectsPath: path.join(tmp, "projects.json"),
    selfChatPath: path.join(tmp, "self-chat.json"),
    adminMetaPath: path.join(tmp, "admin-users.json"),
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore: new StateStore(path.join(tmp, "state.json")),
    vmOpts: { userBase },
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrsA = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "364441410", "content-type": "application/json" };
  const hdrsB = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "999111222", "content-type": "application/json" };
  const intHdrs = { "x-amadeus-internal-key": INTERNAL_KEY, "content-type": "application/json" };

  try {
    // 1. Create project A & configure defaults (VM dir + model + thinking)
    const pCreate = await fetch(`${base}/app/api/projects`, {
      method: "POST",
      headers: hdrsA,
      body: JSON.stringify({ name: "Альфа" }),
    });
    assert.equal(pCreate.status, 200);
    const { project: projA } = await pCreate.json();
    assert.equal(projA.name, "Альфа");

    const pPatch = await fetch(`${base}/app/api/projects/patch`, {
      method: "POST",
      headers: hdrsA,
      body: JSON.stringify({
        id: projA.id,
        name: "Проект Альфа",
        defaults: {
          workspace: { mode: "vm", relPath: "myproj" },
          model: "openai/gpt-6.2-sol",
          thinkingLevel: "high",
        },
      }),
    });
    assert.equal(pPatch.status, 200);
    const { project: projA2 } = await pPatch.json();
    assert.equal(projA2.name, "Проект Альфа");
    assert.equal(projA2.defaults.model, "openai/gpt-6.2-sol");
    assert.equal(projA2.defaults.thinkingLevel, "high");
    assert.equal(projA2.defaults.workspace.mode, "vm");

    // Owner B cannot patch Owner A's project
    const crossPatch = await fetch(`${base}/app/api/projects/patch`, {
      method: "POST",
      headers: hdrsB,
      body: JSON.stringify({ id: projA.id, name: "Взлом" }),
    });
    assert.equal(crossPatch.status, 404);

    // 2. Create two sessions inside projA — they inherit defaults automatically!
    const s1Res = await fetch(`${base}/app/api/sessions`, {
      method: "POST",
      headers: hdrsA,
      body: JSON.stringify({ title: "Чат 1", projectId: projA.id, telegram: false }),
    });
    assert.equal(s1Res.status, 200);
    const { session: s1 } = await s1Res.json();
    assert.equal(s1.projectId, projA.id);
    assert.equal(s1.model, "openai/gpt-6.2-sol");
    assert.equal(s1.thinkingLevel, "high");
    assert.equal(s1.workspace.mode, "vm");

    const s2Res = await fetch(`${base}/app/api/sessions`, {
      method: "POST",
      headers: hdrsA,
      body: JSON.stringify({ title: "Чат 2", projectId: projA.id, telegram: false }),
    });
    const { session: s2 } = await s2Res.json();

    // Ungrouped session for Owner A + secret session for Owner B
    const s3Res = await fetch(`${base}/app/api/sessions`, {
      method: "POST",
      headers: hdrsA,
      body: JSON.stringify({ title: "Вне проекта", telegram: false }),
    });
    const { session: s3 } = await s3Res.json();

    const sBRes = await fetch(`${base}/app/api/sessions`, {
      method: "POST",
      headers: hdrsB,
      body: JSON.stringify({ title: "Чужой секрет", telegram: false }),
    });
    const { session: sB } = await sBRes.json();

    histories.set(s1.key, [{ role: "user", content: [{ type: "text", text: "обсуждаем квантовый реактор в проекте альфа" }], timestamp: 1000 }]);
    histories.set(s2.key, [{ role: "assistant", content: [{ type: "text", text: "чертеж квантовый реактор готов" }], timestamp: 2000 }]);
    histories.set(s3.key, [{ role: "user", content: [{ type: "text", text: "квантовый реактор упомянут вне проекта" }], timestamp: 3000 }]);
    histories.set(sB.key, [{ role: "user", content: [{ type: "text", text: "квантовый реактор чужого пользователя" }], timestamp: 4000 }]);

    // 3. Search within project from s1 -> finds s2 ONLY (not s3 ungrouped, not sB other owner!)
    const projSearch = await fetch(`${base}/internal/search/project`, {
      method: "POST",
      headers: intHdrs,
      body: JSON.stringify({ parentSessionKey: s1.key, query: "квантовый реактор" }),
    });
    assert.equal(projSearch.status, 200);
    const projSearchJson = await projSearch.json();
    assert.equal(projSearchJson.ok, true);
    assert.equal(projSearchJson.results.length, 1);
    assert.equal(projSearchJson.results[0].sessionKey, s2.key);

    // 4. Search across ALL dialogs of owner A from s1 -> finds s2 & s3, NEVER sB!
    const allSearch = await fetch(`${base}/internal/search/dialogs`, {
      method: "POST",
      headers: intHdrs,
      body: JSON.stringify({ parentSessionKey: s1.key, query: "квантовый реактор" }),
    });
    assert.equal(allSearch.status, 200);
    const allSearchJson = await allSearch.json();
    assert.equal(allSearchJson.ok, true);
    const foundKeys = allSearchJson.results.map((r) => r.sessionKey);
    assert.ok(foundKeys.includes(s2.key));
    assert.ok(foundKeys.includes(s3.key));
    assert.ok(!foundKeys.includes(sB.key));

    // 4b. UI global search endpoint GET /app/api/search/dialogs?q=... (titleMatches + contentMatches + owner isolation)
    const uiSearch = await fetch(`${base}/app/api/search/dialogs?q=${encodeURIComponent("квантовый")}`, { headers: hdrsA });
    assert.equal(uiSearch.status, 200);
    const uiSearchJson = await uiSearch.json();
    assert.equal(uiSearchJson.ok, true);
    assert.ok(uiSearchJson.contentMatches.length >= 2);
    assert.ok(!uiSearchJson.contentMatches.some((x) => x.sessionKey === sB.key));

    // 4c. Compact session context endpoint POST /app/api/sessions/compact + owner isolation
    const compBad = await fetch(`${base}/app/api/sessions/compact`, {
      method: "POST",
      headers: hdrsB,
      body: JSON.stringify({ sessionKey: s1.key }),
    });
    assert.equal(compBad.status, 403);
    const compOk = await fetch(`${base}/app/api/sessions/compact`, {
      method: "POST",
      headers: hdrsA,
      body: JSON.stringify({ sessionKey: s1.key }),
    });
    assert.equal(compOk.status, 200);
    assert.ok(patchedCalls.some((c) => c.compact === s1.key));

    // 5. Move s3 into projA, then dissolve projA -> all chats remain intact with empty projectId
    const mvRes = await fetch(`${base}/app/api/sessions/move`, {
      method: "POST",
      headers: hdrsA,
      body: JSON.stringify({ sessionKey: s3.key, projectId: projA.id }),
    });
    assert.equal(mvRes.status, 200);

    const disRes = await fetch(`${base}/app/api/projects/delete`, {
      method: "POST",
      headers: hdrsA,
      body: JSON.stringify({ id: projA.id, mode: "dissolve" }),
    });
    assert.equal(disRes.status, 200);
    assert.equal(deletedKeys.length, 0);
    const listAfterDissolve = await (await fetch(`${base}/app/api/sessions`, { headers: hdrsA })).json();
    assert.equal(listAfterDissolve.projects.length, 0);
    assert.ok(listAfterDissolve.sessions.some((x) => x.key === s1.key && x.projectId === ""));

    // 6. Create project B, move s2 into it, then delete WITH CHATS -> s2 gets deleted!
    const pB = (await (await fetch(`${base}/app/api/projects`, { method: "POST", headers: hdrsA, body: JSON.stringify({ name: "Бета" }) })).json()).project;
    await fetch(`${base}/app/api/sessions/move`, { method: "POST", headers: hdrsA, body: JSON.stringify({ sessionKey: s2.key, projectId: pB.id }) });
    const delWithChats = await fetch(`${base}/app/api/projects/delete`, {
      method: "POST",
      headers: hdrsA,
      body: JSON.stringify({ id: pB.id, mode: "with_chats" }),
    });
    assert.equal(delWithChats.status, 200);
    assert.equal((await delWithChats.json()).deletedSessionsCount, 1);
    assert.ok(deletedKeys.includes(s2.key));

    // 7. Telegram internal /limits, /session-info, /session-patch
    const tgLim = await (await fetch(`${base}/internal/telegram/limits`, { method: "POST", headers: intHdrs, body: JSON.stringify({ owner: "364441410" }) })).json();
    assert.equal(tgLim.ok, true);
    assert.match(tgLim.text, /лимиты/i);
    assert.match(tgLim.text, /осталось 75%/i);

    const tgInfo = await (await fetch(`${base}/internal/telegram/session-info`, { method: "POST", headers: intHdrs, body: JSON.stringify({ owner: "364441410" }) })).json();
    assert.equal(tgInfo.ok, true);
    assert.equal(tgInfo.models.length, 2);

    const tgPatch = await (await fetch(`${base}/internal/telegram/session-patch`, {
      method: "POST",
      headers: intHdrs,
      body: JSON.stringify({ owner: "364441410", thinkingLevel: "high", model: "openai/gpt-6.2-sol" }),
    })).json();
    assert.equal(tgPatch.ok, true);
    assert.equal(tgPatch.thinkingLevel, "high");
    assert.equal(tgPatch.model, "openai/gpt-6.2-sol");
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("conversation://<uuid> reader returns AGY transcript + context window and enforces AGY access", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-conv-"));
  const brainDir = path.join(tmp, "brain");
  const convId = "18997888-13f1-47fe-b365-3a7d29400264";
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  await fs.mkdir(logsDir, { recursive: true });
  await fs.writeFile(
    path.join(logsDir, "transcript.jsonl"),
    [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nпроверь файл\n</USER_REQUEST>", created_at: "2026-12-02T01:40:00Z" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "claude-opus-5-5-medium", input_tokens: 12000, cache_read_tokens: 4000, output_tokens: 350, content: "Готово: файл проверен.", created_at: "2026-12-02T01:40:10Z" }),
    ].join("\n") + "\n"
  );

  const cfgPath = path.join(tmp, "openclaw.json");
  const openclawConfig = {
    bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } }],
    channels: { telegram: { allowFrom: ["364441410", "777888999"] } },
  };
  await fs.writeFile(cfgPath, JSON.stringify(openclawConfig));
  const { server } = createChatApiServer({
    gateway: { ready: true, async request() { return { ok: true }; } },
    openclawConfig,
    openclawConfigPath: cfgPath,
    openclawDir: tmp,
    adminMetaPath: path.join(tmp, "admin-users.json"),
    agyBrainDir: brainDir,
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore: new StateStore(path.join(tmp, "state.json")),
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrsAdmin = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "364441410", "content-type": "application/json" };
  const hdrsNonAgy = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "777888999", "content-type": "application/json" };

  try {
    // Enable AGY for admin user
    await fetch(`${base}/admin/api/users/upsert`, { method: "POST", headers: hdrsAdmin, body: JSON.stringify({ id: "364441410", agy: true }) });

    // Non-AGY user is denied 403
    const denied = await fetch(`${base}/app/api/conversation?id=${convId}`, { headers: hdrsNonAgy });
    assert.equal(denied.status, 403);

    // Path traversal rejected 404
    const trav = await fetch(`${base}/app/api/conversation?id=..%2F..%2Fetc%2Fpasswd`, { headers: hdrsAdmin });
    assert.equal(trav.status, 404);

    // Valid UUID succeeds with messages + context window stats
    const okRes = await fetch(`${base}/app/api/conversation?id=${convId}`, { headers: hdrsAdmin });
    assert.equal(okRes.status, 200);
    const data = await okRes.json();
    assert.equal(data.ok, true);
    assert.equal(data.model, "claude-opus-5-5-medium");
    assert.equal(data.contextUsed, 16350);
    assert.equal(data.contextLimit, 200000);
    assert.equal(data.messages.length, 2);
    assert.equal(data.messages[0].text, "проверь файл");
    assert.equal(data.messages[1].text, "Готово: файл проверен.");
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("diff-utils and formatHistoryMessages extract unified diffs, counts, and storage/explorer links", () => {
  // 1. Direct unified diff
  const u = computeUnifiedDiff("a\nb\nc\n", "a\nB\nc\nd\n");
  assert.equal(u.added, 2);
  assert.equal(u.removed, 1);
  assert.ok(u.lines.some((l) => l.kind === "del" && l.text === "b"));
  assert.ok(u.lines.some((l) => l.kind === "add" && l.text === "B"));
  assert.ok(u.lines.some((l) => l.kind === "add" && l.text === "d"));

  // 2. Codex apply_patch parsing (Add / Update / Delete)
  const patch = [
    "*** Begin Patch",
    "*** Add File: src/new.js",
    "+const x = 1;",
    "+export default x;",
    "*** Update File: src/app.js",
    "@@ -1,3 +1,3 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    " const c = 4;",
    "*** Delete File: src/old.js",
    "*** End Patch",
  ].join("\n");
  const parsed = parseApplyPatchText(patch);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].status, "created");
  assert.equal(parsed[0].added, 2);
  assert.equal(parsed[1].status, "modified");
  assert.equal(parsed[1].added, 1);
  assert.equal(parsed[1].removed, 1);
  assert.equal(parsed[2].status, "deleted");

  // 3. Merging multiple edits + enriching for VM storage vs PC explorer
  const merged = mergeDiffEntries([
    ...extractDiffsFromToolCall("edit_file", {
      Path: "/tmp/user-repos/364441410/proj/a.js",
      Target: "old1",
      Replacement: "new1\nnew2",
    }),
    ...extractDiffsFromToolCall("edit_file", {
      Path: "/tmp/user-repos/364441410/proj/a.js",
      Target: "old2",
      Replacement: "new3",
    }),
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].added, 3);
  assert.equal(merged[0].removed, 2);

  const enrichedVm = enrichDiffEntries(merged, {
    owner: "364441410",
    workspace: { mode: "vm", absPath: "/tmp/user-repos/364441410/proj" },
    userBase: "/tmp/user-repos",
  });
  assert.equal(enrichedVm[0].storageRel, "proj/a.js");
  assert.equal(enrichedVm[0].storageDir, "proj");
  assert.equal(enrichedVm[0].vmAbsPath, "/tmp/user-repos/364441410/proj/a.js");

  // 4. formatHistoryMessages with OpenClaw amadeus_write + apply_patch on PC workspace
  const hist = formatHistoryMessages(
    [
      { role: "user", content: [{ type: "text", text: "обнови файлы" }], timestamp: 1 },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            name: "amadeus_write",
            arguments: { path: "src/index.ts", mode: "replace", target: "v1", replacement: "v2\nv3" },
          },
          {
            type: "toolCall",
            name: "apply_patch",
            arguments: { input: "*** Begin Patch\n*** Delete File: src/legacy.ts\n*** End Patch" },
          },
        ],
        timestamp: 2,
      },
      { role: "toolResult", content: [{ type: "text", text: "ok" }], timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "Готово!" }], timestamp: 4 },
    ],
    {
      owner: "364441410",
      workspace: { mode: "pc", localPath: "C:\\Users\\demo\\project", name: "project" },
    }
  );
  assert.equal(hist.length, 2);
  assert.equal(hist[1].diffs.length, 2);
  assert.equal(hist[1].diffs[0].name, "index.ts");
  assert.equal(hist[1].diffs[0].added, 2);
  assert.equal(hist[1].diffs[0].removed, 1);
  assert.equal(hist[1].diffs[0].explorerPath, "C:\\Users\\demo\\project\\src\\index.ts");
  assert.equal(hist[1].diffs[1].status, "deleted");
  assert.equal(hist[1].diffs[1].explorerPath, "C:\\Users\\demo\\project\\src\\legacy.ts");
});

test("AGY backend supports fork (divergence) and rewind (time-leap) with context handoff", async () => {
  const { createAgyBackend } = await import("./agy-backend.mjs");
  const agy = createAgyBackend({ agyBin: "agy" });
  const orig = agy.createSession("364441410", { title: "AGY тест", model: "agy/gemini-4-neon", thinkingLevel: "high" });
  orig.messages.push(
    { id: "u_1", role: "user", text: "первый вопрос", timestamp: 10 },
    { id: "a_1", role: "assistant", text: "первый ответ", timestamp: 20 },
    { id: "u_2", role: "user", text: "второй вопрос", timestamp: 30 },
    { id: "a_2", role: "assistant", text: "второй ответ", timestamp: 40 }
  );

  // Fork at u_2 -> keeps [u_1, a_1], returns editorText "второй вопрос", preserves original untouched
  const forked = agy.forkSession(orig.key, "364441410", "u_2", { title: "Ветка 2" });
  assert.equal(forked.editorText, "второй вопрос");
  assert.equal(forked.session.forkedFrom, orig.key);
  assert.equal(forked.session.messages.length, 2);
  assert.equal(forked.session.replayContextMessages.length, 2);
  assert.equal(orig.messages.length, 4);

  // Rewind original at u_2 -> truncates original to [u_1, a_1] and returns editorText (even with active conversationId!)
  orig.conversationId = "conv-rewind-test-1";
  const rw = agy.rewindSession(orig.key, "364441410", "u_2");
  assert.equal(rw.ok, true);
  assert.equal(orig.conversationId, "");
  assert.equal(rw.editorText, "второй вопрос");
  assert.equal(orig.messages.length, 2);
  assert.equal(orig.replayContextMessages.length, 2);
});

test("AGY backend hybrid PC mode keeps fast local cwd, auto-probes AGENTS.md, survives UUID reconnects, and proxies amadeus_edit/write diffs", async () => {
  const { createAgyBackend } = await import("./agy-backend.mjs");
  const { createPcWorkspaceProxy } = await import("./pc-workspace-proxy.mjs");
  const { spawn } = await import("node:child_process");
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-agypc-"));
  const devId1 = "1df51b2c-60e9-4b91-a18d-6c888d7b49ce";
  const devId2 = "9ab42d1e-77c3-4e82-b10a-3d217f8c51ab";
  const projectDir1 = path.join(tmp, "mounts", devId1, "project");
  const projectDir2 = path.join(tmp, "mounts", devId2, "project");
  await fs.mkdir(path.join(projectDir1, "src"), { recursive: true });
  await fs.mkdir(path.join(projectDir2, "src"), { recursive: true });
  await fs.writeFile(path.join(projectDir1, "README.md"), "# Sleep project\n");
  await fs.writeFile(path.join(projectDir1, "AGENTS.md"), "Always run tests before deploy.\n");
  await fs.writeFile(path.join(projectDir1, "src", "app.js"), "const version = 1;\nconsole.log(version);\n");
  await fs.writeFile(path.join(projectDir2, "src", "app.js"), "const version = 1;\nconsole.log(version);\n");

  let activeDevId = devId1;
  const mockPilot = async ({ action }) =>
    action === "devices"
      ? { devices: [{ id: activeDevId, binding: "b-pc1", label: "DESKTOP-TEST", shares: [{ name: "sleep" }] }] }
      : {};

  // Spin up chat API server to test scoped /internal/pc-tools HTTP bridge end-to-end
  const { server } = createChatApiServer({
    gateway: { ready: true, async request() { return { ok: true }; } },
    openclawConfig: { channels: { telegram: { allowFrom: ["364441410"] } } },
    openclawDir: tmp,
    adminMetaPath: path.join(tmp, "admin-users.json"),
    internalKey: INTERNAL_KEY,
    pilot: mockPilot,
    agyOpts: { mountsRoot: path.join(tmp, "mounts") },
    stateStore: new StateStore(path.join(tmp, "state.json")),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const bridgeUrl = `http://127.0.0.1:${port}/internal/pc-tools`;

  const seenSessionNews = [];
  const seenPrompts = [];
  let spawnCount = 0;

  function fakeSpawn() {
    spawnCount++;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; child.emit("exit", 0, null); };
    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\n");
        } else if (msg.method === "session/new") {
          seenSessionNews.push(msg.params);
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `sid-${seenSessionNews.length}` } }) + "\n");
        } else if (msg.method === "session/set_model") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
        } else if (msg.method === "session/prompt") {
          seenPrompts.push(msg.params);
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-pc" } },
              },
            }) + "\n"
          );
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\n");
        }
      }
    });
    return child;
  }

  const pcProxy = createPcWorkspaceProxy({ pilot: mockPilot, mountsRoot: path.join(tmp, "mounts"), deviceCacheTtlMs: 50 });
  const agy = createAgyBackend({
    agyBin: "agy",
    sandbox: false,
    userBase: path.join(tmp, "user-repos"),
    mountsRoot: path.join(tmp, "mounts"),
    pilotCall: mockPilot,
    pcProxy,
    getPcBridgeUrl: () => bridgeUrl,
    spawnImpl: fakeSpawn,
  });

  try {
    const sess = agy.createSession("364441410", {
      title: "PC AGY",
      workspace: { mode: "pc", bindingId: "b-pc1", deviceLabel: "DESKTOP-TEST", localPath: "C:\\repos\\sleep", name: "sleep" },
    });

    // Turn 1: fast local VM cwd (NOT slow SSHFS mount!), MCP bridge attached, AGENTS.md + root entries probed!
    await new Promise((resolve, reject) => {
      agy.sendTurn({
        sessionKey: sess.key,
        owner: "364441410",
        text: "проверь README",
        workspace: sess.workspace,
        onFinal: resolve,
        onError: (e) => reject(new Error(e.error)),
      });
    });

    assert.equal(spawnCount, 1);
    assert.equal(seenSessionNews.length, 1);
    assert.equal(seenSessionNews[0].cwd, path.join(tmp, "user-repos", "364441410"));
    assert.equal(seenSessionNews[0].mcpServers.length, 1);
    assert.equal(seenSessionNews[0].mcpServers[0].name, "pc");
    const mcpEnvMap = Object.fromEntries(seenSessionNews[0].mcpServers[0].env.map((e) => [e.name, e.value]));
    assert.equal(mcpEnvMap.AMADEUS_PC_API_URL, bridgeUrl);
    assert.match(mcpEnvMap.AMADEUS_PC_TOKEN, /^[a-f0-9]{64}$/);
    assert.match(seenPrompts[0].prompt[0].text, /pc edit/i);
    assert.match(seenPrompts[0].prompt[0].text, /Always run tests before deploy/);
    assert.match(seenPrompts[0].prompt[0].text, /README\.md/);

    // Turn 2 AFTER PC reconnects with a BRAND NEW UUID (devId2):
    // conversationId is preserved AND ACP process is NOT restarted!
    activeDevId = devId2;
    await new Promise((resolve, reject) => {
      agy.sendTurn({
        sessionKey: sess.key,
        owner: "364441410",
        text: "а теперь после реконнекта?",
        workspace: sess.workspace,
        onFinal: resolve,
        onError: (e) => reject(new Error(e.error)),
      });
    });
    assert.equal(spawnCount, 1);
    assert.equal(seenSessionNews.length, 1);
    assert.equal(sess.conversationId, "sid-1");

    // Verify amadeus-pc-mcp.mjs responds to initialize + tools/list + live amadeus_edit via direct/bridge
    const mcpPath = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "amadeus-pc-mcp.mjs");
    const mcpOut = await new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, [mcpPath], {
        env: {
          ...process.env,
          AMADEUS_OWNER: "364441410",
          AMADEUS_MOUNT_DIR: projectDir2,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const lines = [];
      let buf = "";
      proc.stdout.setEncoding("utf8").on("data", (c) => {
        buf += c;
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const parsed = JSON.parse(buf.slice(0, nl));
          lines.push(parsed);
          buf = buf.slice(nl + 1);
          if (parsed.id === 3) {
            proc.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 4,
                method: "tools/call",
                params: { name: "amadeus_read", arguments: { path: "src/app.js" } },
              }) + "\n"
            );
          }
          if (lines.length >= 4) {
            proc.kill();
            resolve(lines.sort((a, b) => a.id - b.id));
          }
        }
      });
      proc.once("error", reject);
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n");
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
      proc.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "edit", arguments: { path: "src/app.js", target: "const version = 1;", replacement: "const version = 2;" } },
        }) + "\n"
      );
    });
    assert.equal(mcpOut[0].result.serverInfo.name, "pc");
    const toolNames = mcpOut[1].result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("exec"));
    assert.ok(toolNames.includes("edit"));
    assert.ok(toolNames.includes("read"));
    assert.ok(toolNames.includes("list"));
    const editRes = JSON.parse(mcpOut[2].result.content[0].text);
    assert.equal(editRes.ok, true);
    assert.match(await fs.readFile(path.join(projectDir2, "src", "app.js"), "utf8"), /const version = 2;/);
    // Legacy amadeus_* alias still works for older conversations
    const aliasReadRes = JSON.parse(mcpOut[3].result.content[0].text);
    assert.equal(aliasReadRes.ok, true);
    assert.match(aliasReadRes.text || aliasReadRes.content || "", /const version = 2;/);

    // Verify /internal/pc-tools rejects invalid bearer tokens with 403
    const badBridge = await fetch(bridgeUrl, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer deadbeef" },
      body: JSON.stringify({ tool: "amadeus_status", args: {} }),
    });
    assert.equal(badBridge.status, 403);

    // Verify pcProxy resolves dynamically after UUID rotation and returns previousContent on amadeus_write overwrite
    const scope = pcProxy.verifyAuthHeader(`Bearer ${mcpEnvMap.AMADEUS_PC_TOKEN}`);
    assert.equal(scope?.owner, "364441410");
    await new Promise((r) => setTimeout(r, 60));
    const listAfterRot = await pcProxy.executeTool(scope, "list", { path: "src" });
    assert.equal(listAfterRot.ok, true);
    assert.ok(listAfterRot.entries.some((e) => e.name === "app.js"));
    const writeAfterRot = await pcProxy.executeTool(scope, "write", {
      path: "src/app.js",
      content: "const version = 3;\n",
    });
    assert.equal(writeAfterRot.ok, true);
    assert.equal(writeAfterRot.existedBefore, true);
    assert.match(writeAfterRot.previousContent, /const version = 2;/);

    // Verify diff-utils extracts both mcp_pc_edit and legacy amadeus_edit with PC explorer path
    const editDiffs = enrichDiffEntries(
      extractDiffsFromToolCall("mcp_pc_edit", {
        path: "src/app.js",
        target: "const version = 1;",
        replacement: "const version = 2;",
      }),
      { owner: "364441410", workspace: sess.workspace }
    );
    assert.equal(editDiffs.length, 1);
    assert.equal(editDiffs[0].added, 1);
    assert.equal(editDiffs[0].removed, 1);
    assert.equal(editDiffs[0].explorerPath, "C:\\repos\\sleep\\src\\app.js");
  } finally {
    agy.shutdown();
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("AGY backend recovers cleanly from wedged session/new timeout and honors abortTurn before session/prompt", async () => {
  const { createAgyBackend } = await import("./agy-backend.mjs");
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-agy-stab-"));
  let spawnCount = 0;
  let sessionNewCalls = [];
  let promptCalls = 0;
  let mode = "hang-first-proc";

  function fakeSpawn() {
    const procIdx = ++spawnCount;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; child.emit("exit", 0, null); };
    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\n");
        } else if (msg.method === "session/new") {
          sessionNewCalls.push({ procIdx, mcpCount: (msg.params?.mcpServers || []).length });
          if (mode === "hang-first-proc" && procIdx === 1) {
            // Simulate wedged ACP process on proc #1 (never answers session/new)
            return;
          }
          if (mode === "slow-for-abort") {
            setTimeout(() => {
              if (!child.killed) {
                child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `sid-ab-${procIdx}` } }) + "\n");
              }
            }, 90);
            return;
          }
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `sid-ok-${procIdx}` } }) + "\n");
        } else if (msg.method === "session/set_model") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
        } else if (msg.method === "session/prompt") {
          promptCalls++;
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered!" } },
              },
            }) + "\n"
          );
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\n");
        }
      }
    });
    return child;
  }

  const agy = createAgyBackend({
    agyBin: "agy",
    sandbox: false,
    userBase: path.join(tmp, "user-repos"),
    sessionInitTimeoutMs: 120,
    spawnImpl: fakeSpawn,
  });

  try {
    // 1. Proc #1 hangs on session/new -> must NOT fire a 2nd concurrent session/new on proc #1;
    //    must recycle cleanly to proc #2 and complete the turn!
    const s1 = agy.createSession("364441410", { title: "Timeout recovery" });
    const res1 = await new Promise((resolve, reject) => {
      agy.sendTurn({
        sessionKey: s1.key,
        owner: "364441410",
        text: "привет",
        onFinal: resolve,
        onError: (e) => reject(new Error(e.error)),
      });
    });
    assert.equal(res1.text, "recovered!");
    assert.equal(spawnCount, 2);
    assert.equal(sessionNewCalls.filter((c) => c.procIdx === 1).length, 1);
    assert.equal(sessionNewCalls.filter((c) => c.procIdx === 2).length, 1);

    // 2. Abort during session/new -> must stop cleanly and NEVER invoke session/prompt!
    mode = "slow-for-abort";
    const beforePrompts = promptCalls;
    const s2 = agy.createSession("364441410", { title: "Abort during init" });
    const abortedRes = await new Promise((resolve, reject) => {
      agy.sendTurn({
        sessionKey: s2.key,
        owner: "364441410",
        text: "отмени меня",
        onFinal: resolve,
        onError: (e) => reject(new Error(e.error)),
      });
      setTimeout(() => agy.abortTurn(s2.key), 25);
    });
    assert.equal(abortedRes.aborted, true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(promptCalls, beforePrompts);
  } finally {
    agy.shutdown();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("POST /app/api/stt transcribes audio and returns HTTP 429 on Whisper rate limit", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-stt-api-"));
  const fakeStt = path.join(tmp, "fake-stt.mjs");
  const modeFile = path.join(tmp, "mode.txt");
  await fs.writeFile(
    fakeStt,
    [
      `#!${process.execPath}`,
      `import fs from "node:fs";`,
      `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();`,
      `if (mode === "429") {`,
      `  console.log(JSON.stringify({ ok: false, rateLimited: true, error: "голосовое api кончилось — напиши текстом" }));`,
      `} else {`,
      `  console.log(JSON.stringify({ ok: true, text: "привет курису", provider: "groq" }));`,
      `}`,
    ].join("\n"),
    { mode: 0o755 }
  );
  await fs.writeFile(modeFile, "ok");

  const prevBin = process.env.AMADEUS_STT_BIN;
  process.env.AMADEUS_STT_BIN = fakeStt;

  const { server } = createChatApiServer({
    gateway: { ready: true, async request() { return { ok: true }; } },
    openclawConfig: { channels: { telegram: { allowFrom: ["364441410"] } } },
    openclawDir: tmp,
    adminMetaPath: path.join(tmp, "admin-users.json"),
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore: new StateStore(path.join(tmp, "state.json")),
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrs = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": "364441410",
    "content-type": "audio/webm",
  };
  try {
    const fakeAudio = Buffer.alloc(128, 0x42);
    const rOk = await fetch(`${base}/app/api/stt`, { method: "POST", headers: hdrs, body: fakeAudio });
    assert.equal(rOk.status, 200);
    const jOk = await rOk.json();
    assert.equal(jOk.ok, true);
    assert.equal(jOk.text, "привет курису");

    await fs.writeFile(modeFile, "429");
    const r429 = await fetch(`${base}/app/api/stt`, { method: "POST", headers: hdrs, body: fakeAudio });
    assert.equal(r429.status, 429);
    const j429 = await r429.json();
    assert.equal(j429.rateLimited, true);
    assert.match(j429.error, /напиши текстом/i);
  } finally {
    if (prevBin === undefined) delete process.env.AMADEUS_STT_BIN;
    else process.env.AMADEUS_STT_BIN = prevBin;
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("buildBwrapAgyArgs isolates owner inside tmpfs home with only own repo, agy state and PC mount", async () => {
  const { buildBwrapAgyArgs } = await import("./agy-backend.mjs");
  const existing = new Set([
    "/usr",
    "/lib",
    "/bin",
    "/etc",
    "/run/systemd/resolve",
    "/home/demo/.local/opt",
    "/home/demo/.local/bin/agy",
    "/home/demo/.local/share/amadeus-chat-api/amadeus-pc-mcp.mjs",
    "/home/demo/.gemini",
    "/run/amadeus-workspaces/dev-1",
  ]);
  const args = buildBwrapAgyArgs({
    owner: "332387588",
    homeDir: "/home/demo",
    userBase: "/home/demo/.openclaw/user-repos",
    agyBin: "/home/demo/.local/bin/agy",
    pcMcpScript: "/home/demo/.local/share/amadeus-chat-api/amadeus-pc-mcp.mjs",
    extraBindDirs: ["/run/amadeus-workspaces/dev-1"],
    existsSync: (p) => existing.has(p),
  });
  const joined = args.join(" ");
  assert.match(joined, /--ro-bind \/run\/systemd\/resolve \/run\/systemd\/resolve/);
  assert.match(joined, /--tmpfs \/home\/demo\b/);
  assert.match(joined, /--bind \/home\/demo\/\.openclaw\/user-repos\/332387588 \/home\/demo\/\.openclaw\/user-repos\/332387588/);
  assert.match(joined, /--bind \/run\/amadeus-workspaces\/dev-1 \/run\/amadeus-workspaces\/dev-1/);
  assert.ok(!joined.includes("openclaw.json"));
  assert.ok(!joined.includes("kurisu-stt-groq.key"));
  assert.equal(args.slice(-4).join(" "), "/home/demo/.local/bin/agy acp --stdio --dangerously-skip-permissions");
});

test("default mirrorTelegram setting, non-TG backfill sync, disconnect tail append, and diverged unity rebuild", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-tgsync-"));
  const tgCalls = [];
  let nextThreadId = 500;
  let nextMsgId = 1000;
  let failDeleteMessage = false;

  const mockFetch = async (url, init = {}) => {
    const u = String(url);
    const method = u.split("/").pop();
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    tgCalls.push({ method, body });
    if (method === "createForumTopic") {
      const tid = ++nextThreadId;
      return new Response(JSON.stringify({ ok: true, result: { message_thread_id: tid, name: body.name } }), { status: 200 });
    }
    if (method === "sendMessage") {
      const mid = ++nextMsgId;
      return new Response(JSON.stringify({ ok: true, result: { message_id: mid } }), { status: 200 });
    }
    if (method === "deleteMessage") {
      if (failDeleteMessage) {
        return new Response(JSON.stringify({ ok: false, description: "message can't be deleted" }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }
    if (method === "deleteForumTopic" || method === "editForumTopic") {
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  };

  const histories = new Map();
  let handleEvtRef = null;
  const openclawConfig = {
    agents: { defaults: { model: { primary: "openai/gpt-6.2-astra" }, thinkingDefault: "medium" } },
    bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } }],
    channels: { telegram: { allowFrom: ["364441410"], accounts: { default: { botToken: "123456:TEST_TOKEN" } } } },
  };

  const stateStore = new StateStore(path.join(tmp, "state.json"));
  const { server, handleGatewayEvent } = createChatApiServer({
    gateway: {
      ready: true,
      async request(method, params) {
        if (method === "sessions.list") return { sessions: [] };
        if (method === "sessions.patch") return { ok: true };
        if (method === "chat.history") {
          return { messages: histories.get(params.sessionKey) || [] };
        }
        if (method === "chat.send") {
          const runId = params.idempotencyKey || "run-1";
          const arr = histories.get(params.sessionKey) || [];
          arr.push({ role: "user", content: [{ type: "text", text: params.message }], timestamp: Date.now() });
          const replyText = `Ответ на: ${params.message}`;
          arr.push({ role: "assistant", content: [{ type: "text", text: replyText }], timestamp: Date.now() + 1 });
          histories.set(params.sessionKey, arr);
          setTimeout(() => {
            handleEvtRef?.({
              event: "chat",
              payload: {
                sessionKey: params.sessionKey,
                runId,
                state: "final",
                message: { role: "assistant", content: [{ type: "text", text: replyText }] },
              },
            });
          }, 10);
          return { runId, status: "accepted" };
        }
        return {};
      },
    },
    openclawConfig,
    openclawDir: tmp,
    adminMetaPath: path.join(tmp, "admin-users.json"),
    projectsPath: path.join(tmp, "projects.json"),
    internalKey: INTERNAL_KEY,
    botToken: "123456:TEST_TOKEN",
    fetchImpl: mockFetch,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore,
  });
  handleEvtRef = handleGatewayEvent;

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrs = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": "364441410",
    "content-type": "application/json",
  };

  try {
    // 1. Set ungrouped default mirrorTelegram = false -> new chat stays outside TG
    const defRes = await fetch(`${base}/app/api/projects/ungrouped-defaults`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ defaults: { mirrorTelegram: false } }),
    });
    assert.equal(defRes.status, 200);
    assert.equal((await defRes.json()).ungroupedDefaults.mirrorTelegram, false);

    const cRes = await fetch(`${base}/app/api/sessions`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ title: "Локальный чат", engine: "openclaw" }),
    });
    assert.equal(cRes.status, 200);
    const cJson = await cRes.json();
    assert.equal(cJson.telegramCreated, false);
    assert.equal(cJson.session.tgLinked, false);
    assert.equal(cJson.session.tgMirrorEnabled, false);
    assert.equal(tgCalls.filter((c) => c.method === "createForumTopic").length, 0);

    const sk = cJson.session.key;
    // Populate 2 turns before syncing to TG
    histories.set(sk, [
      { role: "user", content: [{ type: "text", text: "первый вопрос" }], timestamp: 1000 },
      { role: "assistant", content: [{ type: "text", text: "первый ответ" }], timestamp: 1001 },
      { role: "user", content: [{ type: "text", text: "второй вопрос" }], timestamp: 1002 },
      { role: "assistant", content: [{ type: "text", text: "второй ответ" }], timestamp: 1003 },
    ]);

    // 2. Backfill into Telegram via /app/api/sessions/telegram-sync
    const s1 = await fetch(`${base}/app/api/sessions/telegram-sync`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: sk, paceMs: 0 }),
    });
    assert.equal(s1.status, 200);
    const s1Json = await s1.json();
    assert.equal(s1Json.mode, "created");
    assert.equal(s1Json.syncedCount, 4);
    assert.equal(s1Json.threadId, 501);
    assert.equal(s1Json.session.tgLinked, true);
    assert.equal(s1Json.session.tgMirrorEnabled, true);
    const sent1 = tgCalls.filter((c) => c.method === "sendMessage");
    assert.equal(sent1.length, 4);
    assert.match(sent1[0].body.text, /первый вопрос/);
    assert.equal(sent1[1].body.text, "первый ответ");
    assert.match(sent1[2].body.text, /второй вопрос/);
    assert.equal(sent1[3].body.text, "второй ответ");

    // 3. Live mirroring works going forward on this non-native linked chat
    tgCalls.length = 0;
    const sendLive = await fetch(`${base}/app/api/sessions/send`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: sk, message: "живое сообщение", deliver: true }),
    });
    assert.equal(sendLive.status, 200);
    assert.equal((await sendLive.json()).mirrored, true);
    await new Promise((r) => setTimeout(r, 80));
    const liveSent = tgCalls.filter((c) => c.method === "sendMessage");
    assert.equal(liveSent.length, 2);
    assert.equal(liveSent[0].body.message_thread_id, 501);
    assert.match(liveSent[0].body.text, /живое сообщение/);
    assert.equal(liveSent[1].body.text, "Ответ на: живое сообщение");

    // 4. Disconnect from TG, add 1 more turn while disconnected, then re-sync -> appends ONLY missing tail
    const disc = await fetch(`${base}/app/api/sessions/patch`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: sk, telegramMirrorEnabled: false }),
    });
    assert.equal(disc.status, 200);
    assert.equal((await disc.json()).session.tgMirrorEnabled, false);

    tgCalls.length = 0;
    const sendOff = await fetch(`${base}/app/api/sessions/send`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: sk, message: "оффлайн сообщение", deliver: false }),
    });
    assert.equal(sendOff.status, 200);
    assert.equal((await sendOff.json()).mirrored, false);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(tgCalls.filter((c) => c.method === "sendMessage").length, 0);

    const s2 = await fetch(`${base}/app/api/sessions/telegram-sync`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: sk, paceMs: 0 }),
    });
    assert.equal(s2.status, 200);
    const s2Json = await s2.json();
    assert.equal(s2Json.mode, "appended");
    assert.equal(s2Json.syncedCount, 2);
    assert.equal(s2Json.threadId, 501);
    const appendedSent = tgCalls.filter((c) => c.method === "sendMessage");
    assert.equal(appendedSent.length, 2);
    assert.match(appendedSent[0].body.text, /оффлайн сообщение/);
    assert.equal(appendedSent[1].body.text, "Ответ на: оффлайн сообщение");

    // 5. Diverged history (simulated rewind replacing tail):
    // 5a. When deleteMessage succeeds -> deletes ONLY stale messages in same topic and replays new suffix
    const curHist = histories.get(sk);
    histories.set(sk, [
      ...curHist.slice(0, 4),
      { role: "user", content: [{ type: "text", text: "переписанная ветка" }], timestamp: 2000 },
      { role: "assistant", content: [{ type: "text", text: "новый ответ ветки" }], timestamp: 2001 },
    ]);
    tgCalls.length = 0;
    const s3 = await fetch(`${base}/app/api/sessions/telegram-sync`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: sk, paceMs: 0 }),
    });
    assert.equal(s3.status, 200);
    const s3Json = await s3.json();
    assert.equal(s3Json.mode, "rebuilt");
    assert.equal(s3Json.threadId, 501);
    assert.equal(s3Json.syncedCount, 2);
    assert.ok(tgCalls.filter((c) => c.method === "deleteMessage").length >= 4);
    assert.equal(tgCalls.filter((c) => c.method === "deleteForumTopic").length, 0);

    // 5b. When deleteMessage fails (e.g. >48h old) -> cleanly deletes topic, creates new topic 502, replays all 6 messages!
    failDeleteMessage = true;
    histories.set(sk, [
      ...curHist.slice(0, 2),
      { role: "user", content: [{ type: "text", text: "полностью новая ветка" }], timestamp: 3000 },
    ]);
    tgCalls.length = 0;
    const s4 = await fetch(`${base}/app/api/sessions/telegram-sync`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: sk, paceMs: 0 }),
    });
    assert.equal(s4.status, 200);
    const s4Json = await s4.json();
    assert.equal(s4Json.mode, "rebuilt");
    assert.equal(s4Json.threadId, 502);
    assert.equal(s4Json.syncedCount, 3);
    assert.equal(tgCalls.filter((c) => c.method === "deleteForumTopic").length, 1);
    assert.equal(tgCalls.filter((c) => c.method === "createForumTopic").length, 1);
    assert.equal(tgCalls.filter((c) => c.method === "sendMessage").length, 3);
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("2-way Telegram topic routing: inbound messages, /model, /think, and shadow suppression for AGY chats", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-tgagy-"));
  const tgCalls = [];
  const gwPatches = [];

  const mockFetch = async (url, init = {}) => {
    const method = String(url).split("/").pop();
    const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
    tgCalls.push({ method, body });
    if (method === "createForumTopic") {
      return new Response(JSON.stringify({ ok: true, result: { message_thread_id: 777, name: body.name } }), { status: 200 });
    }
    if (method === "sendMessage") {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 9100 + tgCalls.length } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };

  function fakeSpawn() {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; child.emit("exit", 0, null); };
    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\n");
        } else if (msg.method === "session/new") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-tg-sid-1" } }) + "\n");
        } else if (msg.method === "session/set_model") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
        } else if (msg.method === "session/prompt") {
          const text = msg.params?.prompt?.[0]?.text || "";
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `AGY ответ: ${text}` } },
              },
            }) + "\n"
          );
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\n");
        }
      }
    });
    return child;
  }

  const openclawConfig = {
    agents: { defaults: { model: { primary: "openai/gpt-6.2-astra" }, thinkingDefault: "medium" } },
    bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } }],
    channels: { telegram: { allowFrom: ["364441410"], accounts: { default: { botToken: "123456:TEST_TOKEN" } } } },
  };
  const cfgPath = path.join(tmp, "openclaw.json");
  await fs.writeFile(cfgPath, JSON.stringify(openclawConfig));
  const stateStore = new StateStore(path.join(tmp, "state.json"));

  const { server } = createChatApiServer({
    gateway: {
      ready: true,
      async request(method, params) {
        if (method === "sessions.list") {
          return {
            sessions: [
              // Shadow native TG session on the SAME threadId 777 -> must be hidden from sidebar!
              { key: "agent:admin:telegram:direct:364441410:thread:364441410:777", updatedAt: Date.now() },
              // Normal unrelated TG thread 888 -> must stay visible!
              { key: "agent:admin:telegram:direct:364441410:thread:364441410:888", updatedAt: Date.now() - 1000 },
            ],
          };
        }
        if (method === "sessions.patch") {
          gwPatches.push(params);
          return { ok: true };
        }
        if (method === "models.list") {
          return {
            models: [{ id: "gpt-6.2-astra", provider: "openai", name: "Codex Astra", reasoning: true, thinkingLevels: ["low", "medium", "high"] }],
          };
        }
        return {};
      },
    },
    openclawConfig,
    openclawConfigPath: cfgPath,
    openclawDir: tmp,
    adminMetaPath: path.join(tmp, "admin-users.json"),
    agySessionsPath: path.join(tmp, "agy-sessions.json"),
    agyOpts: {
      agyBin: "agy",
      sandbox: false,
      userBase: path.join(tmp, "user-repos"),
      spawnImpl: fakeSpawn,
      execFileImpl: async () => ({
        stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n",
      }),
    },
    internalKey: INTERNAL_KEY,
    fetchImpl: mockFetch,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore,
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrs = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "364441410", "content-type": "application/json" };
  const intHdrs = { "x-amadeus-internal-key": INTERNAL_KEY, "content-type": "application/json" };

  try {
    // Enable AGY for owner
    await fetch(`${base}/admin/api/users/upsert`, { method: "POST", headers: hdrs, body: JSON.stringify({ id: "364441410", agy: true }) });

    // Create AGY chat mirrored to Telegram topic 777
    const cRes = await fetch(`${base}/app/api/sessions`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ title: "тест2", engine: "agy", telegram: true }),
    });
    assert.equal(cRes.status, 200);
    const { session: agySess } = await cRes.json();
    assert.equal(agySess.tgThreadId, 777);

    // 1. /internal/telegram/session-info with native TG sessionKey + threadId 777 MUST return AGY engine & AGY models!
    const infoRes = await fetch(`${base}/internal/telegram/session-info`, {
      method: "POST",
      headers: intHdrs,
      body: JSON.stringify({
        owner: "364441410",
        sessionKey: "agent:admin:telegram:direct:364441410:thread:364441410:777",
        threadId: 777,
      }),
    });
    assert.equal(infoRes.status, 200);
    const info = await infoRes.json();
    assert.equal(info.engine, "agy");
    assert.equal(info.sessionKey, agySess.key);
    assert.ok(info.models.some((m) => m.id === "agy/claude-opus-5-5"));
    assert.ok(!info.models.some((m) => m.id === "openai/gpt-6.2-astra"));

    // 2. /internal/telegram/session-patch switches AGY model + thinkingLevel without touching OpenClaw gateway!
    const patchRes = await fetch(`${base}/internal/telegram/session-patch`, {
      method: "POST",
      headers: intHdrs,
      body: JSON.stringify({ owner: "364441410", threadId: 777, model: "agy/claude-opus-5-5", thinkingLevel: "medium" }),
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.engine, "agy");
    assert.equal(patched.model, "agy/claude-opus-5-5");
    assert.equal(patched.thinkingLevel, "medium");
    assert.equal(gwPatches.length, 0);

    // 3. /internal/telegram/inbound routes Telegram topic 777 user message into AGY & mirrors reply back to Telegram!
    tgCalls.length = 0;
    const inRes = await fetch(`${base}/internal/telegram/inbound`, {
      method: "POST",
      headers: intHdrs,
      body: JSON.stringify({
        owner: "364441410",
        sessionKey: "agent:admin:telegram:direct:364441410:thread:364441410:777",
        threadId: 777,
        text: "продолжаем в телеге",
        messageId: 9001,
      }),
    });
    assert.equal(inRes.status, 200);
    const inJson = await inRes.json();
    assert.equal(inJson.claimed, true);
    assert.equal(inJson.engine, "agy");
    assert.equal(inJson.sessionKey, agySess.key);

    await new Promise((r) => setTimeout(r, 120));

    // Verify Amadeus history now contains BOTH user Telegram message and AGY reply!
    const histRes = await fetch(`${base}/app/api/sessions/history?key=${encodeURIComponent(agySess.key)}`, { headers: hdrs });
    const histJson = await histRes.json();
    assert.equal(histJson.messages.length, 2);
    assert.equal(histJson.messages[0].role, "user");
    assert.equal(histJson.messages[0].text, "продолжаем в телеге");
    assert.equal(histJson.messages[1].role, "assistant");
    assert.match(histJson.messages[1].text, /AGY ответ: продолжаем в телеге/);

    // Verify Telegram received AGY's reply in topic 777 replying to messageId 9001!
    const sentMsgs = tgCalls.filter((c) => c.method === "sendMessage");
    assert.equal(sentMsgs.length, 1);
    assert.equal(sentMsgs[0].body.message_thread_id, 777);
    assert.equal(sentMsgs[0].body.reply_parameters?.message_id, 9001);
    assert.match(sentMsgs[0].body.text, /AGY ответ: продолжаем в телеге/);

    // 4. Unlinked Telegram topic 888 is NOT claimed (stays native OpenClaw)
    const unlinkedRes = await fetch(`${base}/internal/telegram/inbound`, {
      method: "POST",
      headers: intHdrs,
      body: JSON.stringify({ owner: "364441410", threadId: 888, text: "обычный чат", messageId: 9002 }),
    });
    assert.equal((await unlinkedRes.json()).claimed, false);

    // 5. GET /app/api/sessions suppresses shadow native TG session 777 while keeping 888 and AGY тест2!
    const listJson = await (await fetch(`${base}/app/api/sessions`, { headers: hdrs })).json();
    const keys = listJson.sessions.map((s) => s.key);
    assert.ok(keys.includes(agySess.key));
    assert.ok(!keys.includes("agent:admin:telegram:direct:364441410:thread:364441410:777"));
    assert.ok(keys.includes("agent:admin:telegram:direct:364441410:thread:364441410:888"));
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("AGY session/prompt uses sliding inactivity timeout and persists partial replies on timeout or server shutdown", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const { createAgyBackend } = await import("./agy-backend.mjs");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-agy-inactivity-"));
  const sessionsFile = path.join(tmp, "agy-sessions.json");
  let mode = "streaming-long";
  let cancelCount = 0;

  function fakeSpawn() {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => {
      if (!child.killed) {
        child.killed = true;
        child.emit("exit", 0, "SIGTERM");
      }
    };
    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\n");
        } else if (msg.method === "session/new") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `sid-${mode}` } }) + "\n");
        } else if (msg.method === "session/load") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
        } else if (msg.method === "session/set_model") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
        } else if (msg.method === "session/cancel") {
          cancelCount += 1;
        } else if (msg.method === "session/prompt") {
          const sid = msg.params.sessionId;
          if (mode === "streaming-long") {
            // Emit 4 chunks spaced 60ms apart = 240ms total (> 130ms inactivity timeout!)
            for (let k = 1; k <= 4; k++) {
              setTimeout(() => {
                if (child.killed) return;
                child.stdout.write(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: sid,
                      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `часть-${k} ` } },
                    },
                  }) + "\n"
                );
              }, k * 60);
            }
            setTimeout(() => {
              if (child.killed) return;
              child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\n");
            }, 270);
          } else if (mode === "stall-after-partial") {
            // Emit partial answer then go silent past 130ms inactivity timeout
            setTimeout(() => {
              if (child.killed) return;
              child.stdout.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: sid,
                    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Успел исправить 3 файла" } },
                  },
                }) + "\n"
              );
            }, 20);
          } else if (mode === "shutdown-mid-turn") {
            setTimeout(() => {
              if (child.killed) return;
              child.stdout.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: sid,
                    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Прогресс до рестарта" } },
                  },
                }) + "\n"
              );
            }, 20);
          }
        }
      }
    });
    return child;
  }

  const agy = createAgyBackend({
    agyBin: "agy",
    sandbox: false,
    userBase: path.join(tmp, "user-repos"),
    sessionsPath: sessionsFile,
    promptInactivityTimeoutMs: 130,
    promptMaxDurationMs: 2000,
    spawnImpl: fakeSpawn,
  });

  try {
    // 1. Long active streaming turn > inactivityTimeoutMs succeeds without timing out!
    const s1 = agy.createSession("364441410", { title: "Long active turn" });
    const okRes = await new Promise((resolve, reject) => {
      agy.sendTurn({
        sessionKey: s1.key,
        owner: "364441410",
        text: "делай длинную задачу",
        onFinal: resolve,
        onError: (e) => reject(new Error(e.error)),
      });
    });
    assert.equal(okRes.text, "часть-1 часть-2 часть-3 часть-4");

    // 2. Real silence timeout persists partial reply into session history AND sends session/cancel!
    mode = "stall-after-partial";
    const s2 = agy.createSession("364441410", { title: "Stall after partial" });
    const errRes = await new Promise((resolve, reject) => {
      agy.sendTurn({
        sessionKey: s2.key,
        owner: "364441410",
        text: "начни и зависни",
        onFinal: () => reject(new Error("expected timeout error")),
        onError: resolve,
      });
    });
    assert.match(errRes.error, /AGY ACP timeout \(session\/prompt: no activity/);
    assert.ok(cancelCount >= 1);
    const hist2 = agy.getHistory(s2.key);
    assert.equal(hist2.length, 2);
    assert.equal(hist2[1].role, "assistant");
    assert.match(hist2[1].text, /Успел исправить 3 файла/);
    assert.match(hist2[1].text, /прервано: таймаут ожидания ответа/);

    // 3. Graceful shutdown mid-turn flushes partial reply to agy-sessions.json on disk!
    mode = "shutdown-mid-turn";
    const s3 = agy.createSession("364441410", { title: "Shutdown mid turn" });
    await new Promise((resolve) => {
      agy.sendTurn({
        sessionKey: s3.key,
        owner: "364441410",
        text: "работай до рестарта",
        onDelta: ({ text }) => {
          if (text.includes("Прогресс до рестарта")) {
            assert.equal(agy.getActiveRuns().length, 1);
            agy.shutdown("перезапуск сервера");
            resolve();
          }
        },
        onError: () => {},
      });
    });
    const persisted = JSON.parse(await fs.readFile(sessionsFile, "utf8"));
    const savedMsgs = persisted.sessions[s3.key]?.messages || [];
    assert.equal(savedMsgs.length, 2);
    assert.match(savedMsgs[1].text, /Прогресс до рестарта/);
    assert.match(savedMsgs[1].text, /прервано: перезапуск сервера/);
  } finally {
    agy.shutdown();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("AGY and OpenClaw history capture exec commands, exit codes, and stdout/stderr", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const { createAgyBackend } = await import("./agy-backend.mjs");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-exec-hist-"));

  function fakeSpawn() {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; child.emit("exit", 0, null); };
    let buf = "";
    child.stdin.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === "initialize") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\n");
        } else if (msg.method === "session/new") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sid-exec-1" } }) + "\n");
        } else if (msg.method === "session/set_model") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
        } else if (msg.method === "session/prompt") {
          const sid = msg.params.sessionId;
          // Emit PC exec start + completed output
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc-1",
                  name: "mcp_pc_exec",
                  status: "in_progress",
                  args: { command: "git status -sb" },
                },
              },
            }) + "\n"
          );
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc-1",
                  name: "mcp_pc_exec",
                  status: "completed",
                  content: [{ type: "text", text: JSON.stringify({ ok: true, exitCode: 0, stdout: "## main\n M app.js\n", stderr: "" }) }],
                },
              },
            }) + "\n"
          );
          child.stdout.write(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: sid,
                update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Проверил статус." } },
              },
            }) + "\n"
          );
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\n");
        }
      }
    });
    return child;
  }

  const agy = createAgyBackend({
    agyBin: "agy",
    sandbox: false,
    userBase: path.join(tmp, "user-repos"),
    spawnImpl: fakeSpawn,
  });

  try {
    const s = agy.createSession("364441410", { title: "Exec capture" });
    await new Promise((resolve, reject) => {
      agy.sendTurn({
        sessionKey: s.key,
        owner: "364441410",
        text: "проверь git",
        onFinal: resolve,
        onError: (e) => reject(new Error(e.error)),
      });
    });
    const hist = agy.getHistory(s.key);
    assert.equal(hist.length, 2);
    assert.equal(hist[1].execs.length, 1);
    assert.equal(hist[1].execs[0].cmd, "git status -sb");
    assert.equal(hist[1].execs[0].target, "pc");
    assert.equal(hist[1].execs[0].exitCode, 0);
    assert.match(hist[1].execs[0].stdout, /M app\.js/);
    assert.ok(hist[1].model);
    assert.equal(hist[1].thinkingLevel, "high");

    // Also verify OpenClaw formatHistoryMessages captures gateway_exec + shell-redirect diffs + model/effort!
    const ocHist = formatHistoryMessages(
      [
        { role: "user", content: [{ type: "text", text: "создай и измени файл" }], timestamp: 1000 },
        {
          role: "assistant",
          model: "gpt-6.2-sol",
          provider: "openai",
          content: [
            {
              type: "toolCall",
              id: "call-42",
              name: "gateway_exec",
              arguments: {
                workdir: "/home/demo/.openclaw/user-repos/364441410",
                command: "printf '%s\\n' 'строка 1' > amadeus-test.txt && printf '%s\\n' 'строка 2' >> amadeus-test.txt",
              },
            },
          ],
          timestamp: 1001,
        },
        {
          role: "toolResult",
          toolCallId: "call-42",
          toolName: "gateway_exec",
          details: { exitCode: 0, cwd: "/home/demo/.openclaw/user-repos/364441410" },
          content: [{ type: "text", text: "ok" }],
          timestamp: 1002,
        },
        { role: "assistant", model: "gpt-6.2-sol", provider: "openai", content: [{ type: "text", text: "Готово!" }], timestamp: 1003 },
      ],
      {
        owner: "364441410",
        userBase: "/home/demo/.openclaw/user-repos",
        turnMeta: [{ ts: 999, model: "openai/gpt-6.2-sol", thinkingLevel: "medium" }],
      }
    );
    assert.equal(ocHist.length, 2);
    assert.equal(ocHist[1].model, "openai/gpt-6.2-sol");
    assert.equal(ocHist[1].thinkingLevel, "medium");
    assert.equal(ocHist[1].execs.length, 1);
    assert.equal(ocHist[1].execs[0].exitCode, 0);
    assert.equal(ocHist[1].execs[0].cwd, "/home/demo/.openclaw/user-repos/364441410");
    assert.equal(ocHist[1].diffs.length, 1);
    assert.equal(ocHist[1].diffs[0].name, "amadeus-test.txt");
    assert.equal(ocHist[1].diffs[0].storageRel, "amadeus-test.txt");
    assert.equal(ocHist[1].diffs[0].added, 2);
  } finally {
    agy.shutdown();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("readAgyBrainTranscript and native AGY subagent manager recover full logs, send_message reports, and live running progress", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-sub-transcript-"));
  const brainDir = path.join(tmp, "brain");
  const parentCid = "11111111-1111-4111-8111-111111111111";
  const doneCid = "22222222-2222-4222-8222-222222222222";
  const runningCid = "33333333-3333-4333-8333-333333333333";

  try {
    // 1. Finished subagent with SYSTEM_MESSAGE (>4000 chars), tool_calls, send_message report, and final PLANNER_RESPONSE
    const doneLogs = path.join(brainDir, doneCid, ".system_generated", "logs");
    await fs.mkdir(doneLogs, { recursive: true });
    const longTask = "Прочитай все файлы модуля UI и реализуй HUD. " + "x".repeat(4200);
    const doneRows = [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-02T23:47:17Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T23:47:17Z sender=${parentCid} priority=MESSAGE_PRIORITY_HIGH content=${longTask}\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-02T23:48:00Z",
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 9200,
        cache_read_tokens: 12000,
        output_tokens: 350,
        tool_calls: [
          {
            name: "mcp_pc_read",
            args: { path: '"src/Hud.cs"', toolSummary: '"Read Hud.cs"' },
          },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-02T23:56:08Z",
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 2500,
        cache_read_tokens: 120000,
        output_tokens: 1800,
        tool_calls: [
          {
            name: "send_message",
            args: {
              Recipient: JSON.stringify(parentCid),
              Message: JSON.stringify("## Итог работы HUD\n- Реализованы все панели\n- `dotnet build`: 0 ошибок"),
            },
          },
        ],
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-02T23:56:18Z",
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 3900,
        cache_read_tokens: 124000,
        output_tokens: 110,
        content: "Готово. Отчёт отправлен координатору.",
      },
    ];
    await fs.writeFile(path.join(doneLogs, "transcript.jsonl"), doneRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const parsedDone = readAgyBrainTranscript(doneCid, { brainDir });
    assert.ok(parsedDone);
    assert.equal(parsedDone.status, "done");
    assert.equal(parsedDone.parentConversationId, parentCid);
    assert.equal(parsedDone.startedAt, Date.parse("2026-12-02T23:47:17Z"));
    assert.equal(parsedDone.finishedAt, Date.parse("2026-12-02T23:56:18Z"));
    assert.ok(parsedDone.tools.includes("mcp_pc_read"));
    assert.ok(parsedDone.messages.some((m) => m.role === "user" && m.text.includes("реализуй HUD")));
    assert.ok(parsedDone.messages.some((m) => m.role === "assistant" && m.text.includes("Итог работы HUD")));
    assert.ok(parsedDone.messages.some((m) => m.role === "assistant" && m.text.includes("Готово.")));
    assert.match(parsedDone.lastAssistantText, /Итог работы HUD/);

    // 2. Currently running subagent (only tool calls so far, no final content)
    const runLogs = path.join(brainDir, runningCid, ".system_generated", "logs");
    await fs.mkdir(runLogs, { recursive: true });
    const nowIso = new Date().toISOString();
    const runRows = [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: nowIso,
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentCid} content=Проверь сеть и UDP\n</SYSTEM_MESSAGE>`,
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: nowIso,
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 5000,
        cache_read_tokens: 0,
        output_tokens: 200,
        tool_calls: [
          { name: "mcp_pc_read", args: { path: '"src/Net/Udp.cs"', toolSummary: '"Read Udp.cs"' } },
        ],
      },
    ];
    await fs.writeFile(path.join(runLogs, "transcript.jsonl"), runRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const parsedRun = readAgyBrainTranscript(runningCid, { brainDir });
    assert.ok(parsedRun);
    assert.equal(parsedRun.status, "running");
    assert.equal(parsedRun.finishedAt, 0);
    assert.ok(parsedRun.messages.some((m) => m.role === "assistant" && m.text.includes("Read Udp.cs")));

    // 3. Parent transcript with "Created the following subagent" -> auto-discovery for legacy record with empty convId!
    const parentLogs = path.join(brainDir, parentCid, ".system_generated", "logs");
    await fs.mkdir(parentLogs, { recursive: true });
    const parentRows = [
      {
        step_index: 10,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-02T23:47:17Z",
        content: `Created the following subagent:\n{\n  "conversationId": "${doneCid}"\n}`,
      },
    ];
    await fs.writeFile(path.join(parentLogs, "transcript.jsonl"), parentRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const subStorePath = path.join(tmp, "subagents.json");
    await fs.writeFile(
      subStorePath,
      JSON.stringify({
        items: [
          {
            id: "nat_agy_legacy_1",
            owner: "364441410",
            parentSessionKey: "agy:364441410:parent1",
            childSessionKey: "",
            conversationId: "",
            engine: "agy",
            role: "View and UI HUD Worker",
            prompt: "Прочитай все файлы модуля UI и реализуй HUD.",
            status: "done",
            tools: [],
            outputText: "",
            native: true,
            startedAt: Date.parse("2026-12-02T23:47:15Z"),
            updatedAt: Date.parse("2026-12-02T23:47:16Z"),
            finishedAt: Date.parse("2026-12-02T23:47:16Z"),
          },
        ],
      })
    );

    const mgr = createSubagentManager({
      filePath: subStorePath,
      brainDir,
      agyBackend: {
        getSession: (k) => (k === "agy:364441410:parent1" ? { key: k, conversationId: parentCid } : null),
      },
    });
    const hist = await mgr.getHistory({ id: "nat_agy_legacy_1", owner: "364441410", agentId: "admin" });
    assert.equal(hist.subagent.conversationId, doneCid);
    assert.equal(hist.subagent.status, "done");
    assert.equal(hist.subagent.finishedAt, Date.parse("2026-12-02T23:56:18Z"));
    assert.ok(hist.subagent.contextUsed > 100000);
    assert.match(hist.subagent.outputText, /Итог работы HUD/);
    assert.ok(hist.messages.some((m) => m.role === "assistant" && m.text.includes("Итог работы HUD")));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("AGY getActiveRunSnapshot exposes live steps, status, and startedAt + invoke_subagent parses upd.content", async () => {
  const { createAgyBackend } = await import("./agy-backend.mjs");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-agy-snap-"));
  const fakeAgy = path.join(tmp, "fake-agy.mjs");
  const subConvId = "44444444-4444-4444-8444-444444444444";
  const fakeScript = `#!${process.execPath}
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "snap-sid-1" } });
  } else if (msg.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "snap-sid-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-steps",
          title: "update_steps",
          rawInput: { steps: [{ title: "Шаг 1", status: "done" }, { title: "Шаг 2", status: "in_progress" }] },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "snap-sid-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-sub-1",
          title: "invoke_subagent",
          status: "completed",
          rawInput: { Role: "HUD Worker", TypeName: "worker", Prompt: "Сделай HUD" },
          content: [{ type: "content", content: { type: "text", text: 'Created the following subagent:\\n{"conversationId":"${subConvId}"}' } }],
        },
      },
    });
    setTimeout(() => {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "snap-sid-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Готово!" } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }, 350);
  }
});
`;
  await fs.writeFile(fakeAgy, fakeScript, { mode: 0o755 });

  const bgEvents = [];
  const agy = createAgyBackend({
    filePath: path.join(tmp, "agy-sessions.json"),
    agyBin: fakeAgy,
    userBase: path.join(tmp, "repos"),
    onBackgroundEvent: (ev) => bgEvents.push(ev),
  });
  try {
    const s = agy.createSession("364441410", { title: "snap test", model: "agy/gemini-4-neon", thinkingLevel: "high" });
    let midSnap = null;
    await new Promise((resolve, reject) => {
      agy.sendTurn({
        sessionKey: s.key,
        owner: "364441410",
        text: "запусти тест",
        onSteps: () => {
          midSnap = agy.getActiveRunSnapshot(s.key);
        },
        onFinal: resolve,
        onError: (e) => reject(new Error(e.error)),
      });
    });
    assert.ok(midSnap, "snapshot should be present while turn is active");
    assert.ok(midSnap.startedAt > 0);
    assert.equal(midSnap.steps.length, 2);
    assert.equal(midSnap.steps[1].title, "Шаг 2");
    assert.equal(midSnap.steps[1].status, "in_progress");

    const subEv = bgEvents.find((e) => e.kind === "native_subagent");
    assert.ok(subEv, "native_subagent event should be emitted");
    assert.equal(subEv.conversationId, subConvId);
    assert.equal(subEv.status, "running");
    assert.equal(subEv.output, undefined);
  } finally {
    agy.shutdown();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("readOnly mode, hard PC proxy read-only gate, and side-chats with on-demand parent context & constraints", async () => {
  const { createPcWorkspaceProxy } = await import("./pc-workspace-proxy.mjs");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-sidechat-"));
  const openclawConfig = {
    agents: { defaults: { model: { primary: "openai/gpt-6.2-astra" }, thinkingDefault: "medium" } },
    bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } }],
    channels: { telegram: { allowFrom: ["364441410"] } },
  };
  const histories = new Map();
  const sentPayloads = [];
  const sessList = [];
  const historyReads = [];

  const { server } = createChatApiServer({
    gateway: {
      ready: true,
      async request(method, params) {
        if (method === "sessions.list") return { sessions: sessList };
        if (method === "sessions.patch") return { ok: true };
        if (method === "sessions.delete") return { ok: true };
        if (method === "chat.history") {
          historyReads.push(params.sessionKey);
          return { messages: histories.get(params.sessionKey) || [] };
        }
        if (method === "chat.send") {
          sentPayloads.push({ sessionKey: params.sessionKey, message: params.message });
          const arr = histories.get(params.sessionKey) || [];
          arr.push({ id: `u_${arr.length}`, role: "user", content: [{ type: "text", text: params.message }], timestamp: Date.now() });
          arr.push({ id: `a_${arr.length}`, role: "assistant", content: [{ type: "text", text: `ответ #${arr.length}` }], timestamp: Date.now() + 1 });
          histories.set(params.sessionKey, arr);
          return { ok: true, runId: `run_${sentPayloads.length}` };
        }
        return { ok: true };
      },
    },
    openclawConfig,
    openclawDir: tmp,
    projectsPath: path.join(tmp, "projects.json"),
    selfChatPath: path.join(tmp, "self-chat.json"),
    adminMetaPath: path.join(tmp, "admin-users.json"),
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
    stateStore: new StateStore(path.join(tmp, "state.json")),
    vmOpts: { userBase: path.join(tmp, "user-repos") },
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrs = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "364441410", "content-type": "application/json" };

  try {
    // 1. Create project + parent chat (default readOnly = false)
    const pRes = await fetch(`${base}/app/api/projects`, { method: "POST", headers: hdrs, body: JSON.stringify({ name: "Проект 1" }) });
    const { project } = await pRes.json();
    const sRes = await fetch(`${base}/app/api/sessions`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ title: "Основной", projectId: project.id, telegram: false }),
    });
    const { session: parent } = await sRes.json();
    assert.equal(parent.readOnly, false);
    assert.equal(parent.sideChatOf, "");

    // Add initial messages to parent
    histories.set(parent.key, [
      { id: "m1", role: "user", content: [{ type: "text", text: "Делаем новый модуль авторизации" }], timestamp: 1000 },
      { id: "m2", role: "assistant", content: [{ type: "text", text: "Выбрал JWT + httpOnly cookie" }], timestamp: 1001 },
    ]);

    // 2. Create side-chat attached to parent
    const sideRes = await fetch(`${base}/app/api/sessions/side-chat`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ parentSessionKey: parent.key }),
    });
    assert.equal(sideRes.status, 200);
    const { session: side } = await sideRes.json();
    assert.equal(side.sideChatOf, parent.key);
    assert.equal(side.readOnly, true);
    assert.equal(side.pinned, false);
    assert.equal(side.projectId, project.id);

    // 3. Constraints: cannot pin or move a side-chat
    const pinFail = await fetch(`${base}/app/api/sessions/patch`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: side.key, pinned: true }),
    });
    assert.equal(pinFail.status, 400);

    const moveFail = await fetch(`${base}/app/api/sessions/move`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: side.key, projectId: "" }),
    });
    assert.equal(moveFail.status, 400);

    // 4. Sending must not read or inject parent history, even on the first turn.
    const send1 = await fetch(`${base}/app/api/sessions/send`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: side.key, message: "Почему именно JWT?" }),
    });
    assert.equal(send1.status, 200);
    const send1Json = await send1.json();
    assert.equal(send1Json.contextSummary, undefined);
    assert.doesNotMatch(sentPayloads[0].message, /httpOnly cookie/);
    assert.match(sentPayloads[0].message, /только чтение/);

    const sideHistRes = await fetch(`${base}/app/api/sessions/history?key=${encodeURIComponent(side.key)}`, { headers: hdrs });
    const sideHist = await sideHistRes.json();
    assert.equal(sideHist.messages[0].text, "Почему именно JWT?");
    assert.ok(!sideHist.messages.some((m) => m.kind === "context"));

    // Parent updates remain invisible until explicitly requested.
    histories.get(parent.key).push(
      { id: "m3", role: "user", content: [{ type: "text", text: "Добавь refresh token" }], timestamp: 2000 },
      { id: "m4", role: "assistant", content: [{ type: "text", text: "Добавил ротацию refresh token в Redis" }], timestamp: 2001 }
    );
    const send2 = await fetch(`${base}/app/api/sessions/send`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: side.key, message: "Как хранится refresh?" }),
    });
    assert.equal(send2.status, 200);
    const send2Json = await send2.json();
    assert.equal(send2Json.contextSummary, undefined);
    assert.doesNotMatch(sentPayloads[1].message, /ротацию refresh token в Redis/);
    assert.ok(!historyReads.includes(parent.key));
    const context = (key, args = {}) => fetch(base + "/internal/parent-context", {
      method: "POST", headers: hdrs, body: JSON.stringify({ sessionKey: key, args }),
    });
    const latest = await (await context(side.key, { limit: 1 })).json();
    assert.deepEqual(latest.messages.map((m) => m.text), ["Добавил ротацию refresh token в Redis"]);
    const hit = await (await context(side.key, { query: "JWT" })).json();
    assert.deepEqual(hit.messages.map((m) => m.text), ["Выбрал JWT + httpOnly cookie"]);
    assert.equal((await context(parent.key)).status, 403);

    // 6. Toggle readOnly OFF on side-chat -> allowed and notifies model
    const roOff = await fetch(`${base}/app/api/sessions/patch`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: side.key, readOnly: false }),
    });
    assert.equal(roOff.status, 200);
    assert.equal((await roOff.json()).session.readOnly, false);

    await fetch(`${base}/app/api/sessions/send`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: side.key, message: "Теперь поправь конфиг" }),
    });
    assert.match(sentPayloads[2].message, /отключён/);

    // 7. Hard PC proxy read-only gate blocks edit/write/exec dynamically
    let roFlag = true;
    const pcProxy = createPcWorkspaceProxy({
      isSessionReadOnly: (sk) => sk === side.key && roFlag,
    });
    const tok = pcProxy.mintToken({ owner: "364441410", sessionKey: side.key, deviceLabel: "PC" });
    const scope = pcProxy.verifyAuthHeader(`Bearer ${tok}`);
    for (const tool of ["edit", "write", "exec"]) {
      const blocked = await pcProxy.executeTool(scope, tool, { path: "a.txt", content: "x", command: "dir" });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.readOnlyBlocked, true);
    }
    roFlag = false;
    const unblocked = await pcProxy.executeTool(scope, "exec", { command: "" });
    assert.equal(unblocked.readOnlyBlocked, undefined);
    assert.match(unblocked.error, /Parameter 'command' is required/);

    // 8. Deleting parent detaches side-chat cleanly instead of orphaning
    const delParent = await fetch(`${base}/app/api/sessions/delete`, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ sessionKey: parent.key }),
    });
    assert.equal(delParent.status, 200);
    const listAfter = await (await fetch(`${base}/app/api/sessions`, { headers: hdrs })).json();
    const detachedSide = listAfter.sessions.find((x) => x.key === side.key);
    assert.ok(detachedSide);
    assert.equal(detachedSide.sideChatOf, "");
    assert.equal((await context(side.key)).status, 403);
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("PC file links (/app/api/artifact-text, /app/api/pc-file) and Environment Browser PC roots work with strict owner isolation", async () => {
  const { extractLocalArtifactPaths } = await import("./storage-artifacts.mjs");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-pc-browse-"));
  const mountsRoot = path.join(tmp, "mounts");
  const devId = "9ef96bfd-7af8-4f16-85c6-c9c327a242ad";
  const projRoot = path.join(mountsRoot, devId, "project");
  await fs.mkdir(path.join(projRoot, "RISK-OF-TRAIN", "tools"), { recursive: true });
  await fs.writeFile(path.join(projRoot, "RISK-OF-TRAIN", "package.json"), '{"name":"risk-of-train","scripts":{"check":"node tools/godot.mjs"}}\n');
  await fs.writeFile(path.join(projRoot, "RISK-OF-TRAIN", "tools", "godot.mjs"), "console.log('ok');\n");
  await fs.writeFile(path.join(projRoot, ".env"), "SECRET=nope\n");

  const openclawConfig = {
    agents: { defaults: { model: { primary: "openai/gpt-6.2-astra" }, thinkingDefault: "medium" } },
    bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "364441410" } } }],
    channels: { telegram: { allowFrom: ["364441410", "999111222"] } },
  };
  const { server } = createChatApiServer({
    gateway: { ready: true, async request() { return { ok: true, sessions: [] }; } },
    openclawConfig,
    openclawDir: tmp,
    artifactsPath: path.join(tmp, "artifacts.json"),
    adminMetaPath: path.join(tmp, "admin-users.json"),
    internalKey: INTERNAL_KEY,
    pilot: async (req) => {
      if (req.action === "devices" && String(req.user) === "364441410") {
        return {
          devices: [
            {
              id: devId,
              binding: "bind-1",
              label: "Pecarnya-REREMASTERED",
              shares: [{ id: "folder1", name: "death-world-marathon", write: true }],
            },
          ],
        };
      }
      return { devices: [] };
    },
    agyOpts: { mountsRoot },
    stateStore: new StateStore(path.join(tmp, "state.json")),
    vmOpts: { userBase: path.join(tmp, "user-repos") },
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const hdrsA = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "364441410" };
  const hdrsB = { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "999111222" };

  try {
    // 1. extractLocalArtifactPaths picks up file:///C:/... links
    const extracted = extractLocalArtifactPaths(
      "Готово: [package.json](file:///C:/Users/Pecarnya-REREMASTER/YandexDisk/_active/_4/death-world-marathon/RISK-OF-TRAIN/package.json)"
    );
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].name, "package.json");
    assert.match(extracted[0].path, /^C:\/Users\//);

    // 2. /app/api/artifact-text resolves Windows PC file link (even with leading / or slightly different username)
    const artRes = await fetch(
      `${base}/app/api/artifact-text?path=${encodeURIComponent("/C:/Users/Pecarnya-REREMASTER/YandexDisk/_active/_4/death-world-marathon/RISK-OF-TRAIN/package.json")}`,
      { headers: hdrsA }
    );
    assert.equal(artRes.status, 200);
    const artJson = await artRes.json();
    assert.equal(artJson.ok, true);
    assert.equal(artJson.source, "pc");
    assert.equal(artJson.name, "package.json");
    assert.match(artJson.content, /risk-of-train/);
    assert.ok(artJson.url.startsWith("/app/api/pc-file?"));

    // Blocked secret (.env) and cross-owner are rejected
    const envRes = await fetch(`${base}/app/api/artifact-text?path=${encodeURIComponent("C:/Users/x/death-world-marathon/.env")}`, { headers: hdrsA });
    assert.equal(envRes.status, 404);
    const crossRes = await fetch(`${base}/app/api/artifact-text?path=${encodeURIComponent("RISK-OF-TRAIN/package.json")}`, { headers: hdrsB });
    assert.equal(crossRes.status, 404);

    // 3. /app/api/pc-file streams file directly and enforces owner isolation
    const fileRes = await fetch(`${base}${artJson.url}`, { headers: hdrsA });
    assert.equal(fileRes.status, 200);
    assert.match(await fileRes.text(), /risk-of-train/);
    const crossFile = await fetch(`${base}${artJson.url}`, { headers: hdrsB });
    assert.equal(crossFile.status, 404);

    // 4. /app/api/storage/list returns pcRoots and supports browsing root=pc:<deviceId>
    const rootListRes = await fetch(`${base}/app/api/storage/list?path=.`, { headers: hdrsA });
    assert.equal(rootListRes.status, 200);
    const rootList = await rootListRes.json();
    assert.equal(rootList.pcRoots.length, 1);
    assert.equal(rootList.pcRoots[0].id, `pc:${devId}`);
    assert.equal(rootList.pcRoots[0].folderName, "death-world-marathon");

    const pcDirRes = await fetch(`${base}/app/api/storage/list?root=${encodeURIComponent(`pc:${devId}`)}&path=RISK-OF-TRAIN`, { headers: hdrsA });
    assert.equal(pcDirRes.status, 200);
    const pcDir = await pcDirRes.json();
    assert.equal(pcDir.source, "pc");
    assert.ok(pcDir.dirs.some((d) => d.name === "tools"));
    assert.ok(pcDir.files.some((f) => f.name === "package.json" && f.url.startsWith("/app/api/pc-file?")));
    assert.ok(!pcDir.files.some((f) => f.name === ".env"));

    // Cross-owner cannot browse owner A's PC root
    const crossPcDir = await fetch(`${base}/app/api/storage/list?root=${encodeURIComponent(`pc:${devId}`)}&path=.`, { headers: hdrsB });
    assert.equal(crossPcDir.status, 404);
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
