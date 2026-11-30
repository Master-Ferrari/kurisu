import assert from "node:assert/strict";
import test from "node:test";

import { createChatApiServer } from "./server.mjs";
import {
  classifySession,
  formatHistoryMessages,
  isSessionOwnedBy,
  mintProjectSessionKey,
  resolveAgentForOwner,
} from "./user-scope.mjs";

const INTERNAL_KEY = "a".repeat(40);

test("user-scope strictly isolates sessions by owner ID", () => {
  assert.equal(isSessionOwnedBy("agent:main:telegram:direct:1127143625:thread:1127143625:99", "1127143625"), true);
  assert.equal(isSessionOwnedBy("agent:admin:amadeus:direct:332387588:proj-1234", "332387588"), true);
  assert.equal(isSessionOwnedBy("agent:main:telegram:direct:1127143625:thread:1127143625:99", "332387588"), false);
  assert.equal(isSessionOwnedBy("agent:main:telegram:direct:11271436250", "1127143625"), false);
  assert.equal(isSessionOwnedBy("agent:main:cron:abc", "332387588"), false);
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

test("formatHistoryMessages strips internal toolResult and preserves tool badges", () => {
  const formatted = formatHistoryMessages([
    { role: "user", content: [{ type: "text", text: "Привет" }], timestamp: 1 },
    { role: "assistant", content: [{ type: "toolCall", name: "amadeus_list" }], timestamp: 2 },
    { role: "toolResult", content: [{ type: "text", text: "huge raw json" }], timestamp: 3 },
    { role: "assistant", content: [{ type: "text", text: "Вот файлы" }], timestamp: 4 },
  ]);
  assert.equal(formatted.length, 2);
  assert.equal(formatted[0].text, "Привет");
  assert.deepEqual(formatted[1].tools, ["amadeus_list"]);
  assert.equal(formatted[1].text, "Вот файлы");
});

test("chat API enforces internal key and cross-user isolation", async () => {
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
      if (method === "chat.history") {
        return { messages: [{ role: "user", content: "hi", timestamp: 10 }] };
      }
      if (method === "sessions.patch") return { ok: true };
      return { ok: true, runId: "r1" };
    },
  };

  const { server } = createChatApiServer({
    gateway: mockGateway,
    openclawConfig: {
      bindings: [{ agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: "332387588" } } }],
    },
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [] }),
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Missing internal key -> 403
    const unauth = await fetch(`${base}/app/api/sessions`, { headers: { "x-amadeus-owner": "332387588" } });
    assert.equal(unauth.status, 403);

    // Owner 332387588 sees ONLY their own session, NOT 1127143625's session
    const r = await fetch(`${base}/app/api/sessions`, {
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "332387588" },
    });
    assert.equal(r.status, 200);
    const data = await r.json();
    assert.equal(data.sessions.length, 1);
    assert.equal(data.sessions[0].key, "agent:admin:telegram:direct:332387588:thread:332387588:1");

    // Owner 332387588 attempting to read 1127143625's history -> 403
    const cross = await fetch(
      `${base}/app/api/sessions/history?key=${encodeURIComponent("agent:main:telegram:direct:1127143625:thread:1127143625:2")}`,
      { headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "332387588" } }
    );
    assert.equal(cross.status, 403);

    // Create new project session -> minted under admin for 332387588
    const created = await fetch(`${base}/app/api/sessions`, {
      method: "POST",
      headers: { "x-amadeus-internal-key": INTERNAL_KEY, "x-amadeus-owner": "332387588", "content-type": "application/json" },
      body: JSON.stringify({ title: "My App" }),
    });
    assert.equal(created.status, 200);
    const cjson = await created.json();
    assert.ok(cjson.session.key.startsWith("agent:admin:amadeus:direct:332387588:proj-"));
    assert.equal(classifySession(cjson.session).source, "amadeus");
    assert.ok(mintProjectSessionKey("main", "1127143625", "tile").endsWith(":tile"));
  } finally {
    server.close();
  }
});
