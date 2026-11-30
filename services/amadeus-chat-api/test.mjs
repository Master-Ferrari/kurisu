import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChatApiServer } from "./server.mjs";
import { StateStore } from "./state-store.mjs";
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

test("vm-browser isolates per-user roots and blocks traversal", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "amadeus-vm-"));
  const reposRoot = path.join(tmp, "repos");
  const userBase = path.join(tmp, "user-repos");
  await fs.mkdir(path.join(reposRoot, "tile-project"), { recursive: true });
  const opts = { reposRoot, userBase };
  try {
    // Admin sees repos + personal
    const adminList = await listVmDirectories("332387588", "repos", ".", opts);
    assert.ok(adminList.roots.some((r) => r.id === "repos"));
    assert.ok(adminList.dirs.some((d) => d.name === "tile-project"));

    // Regular friend sees ONLY personal
    const friendList = await listVmDirectories("941254601", "", ".", opts);
    assert.deepEqual(friendList.roots.map((r) => r.id), ["personal"]);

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
  const vmOpts = { reposRoot: path.join(tmp, "repos"), userBase: path.join(tmp, "user-repos") };
  await fs.mkdir(path.join(vmOpts.reposRoot, "demo"), { recursive: true });

  const tgCalls = [];
  const mockFetch = async (url, init) => {
    tgCalls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 700 + tgCalls.length } }) };
  };

  const mockGateway = {
    ready: true,
    async request(method, params) {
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
        rootId: "repos",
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
  } finally {
    server.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
