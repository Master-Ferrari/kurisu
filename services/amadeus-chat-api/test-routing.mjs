import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  defaultRoutingConfig,
  evaluateRouting,
  formatActionSummary,
  formatConditionSummary,
  normalizeRoutingConfig,
} from "./public/modules/routing-engine.js";
import { createRoutingStore } from "./routing.mjs";
import { DatabaseSync } from "node:sqlite";
import { createNodeLimitHistory } from "./node-limit-history.mjs";
import { createChatApiServer } from "./server.mjs";
import { buildRoutingTabItems, createRoutingState } from "./public/modules/admin-routing.js";

test("routing uses the smaller live window per pool without changing weekly history", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const now = Date.now();
  const history = createNodeLimitHistory({ db });
  const short = { label: "5ч", remainingPercent: 0, resetAt: now + 1000 };
  const week = { label: "7д", remainingPercent: 72, resetAt: now + 5000 };
  history.record("n", "codex", { ok: true, providers: [{ windows: [week, short] }] }, now);
  history.record("n", "claude", { ok: true, providers: [{ windows: [
    { ...short, remainingPercent: 90 }, week, { ...week, label: "7д opus", remainingPercent: 1 },
  ] }] }, now);
  history.record("n", "agy", { ok: true, items: [
    { ...week, group: "Gemini Models", label: "Weekly Limit Remaining" },
    { ...short, group: "Gemini Models", label: "Five Hour Limit Remaining", remainingPercent: 12 },
    { ...short, group: "Claude and GPT models", label: "5-hour", remainingPercent: 32 },
  ] }, now);
  const restored = createNodeLimitHistory({ db });
  assert.deepEqual(restored.getLatestRemaining("n", now), {
    codex: 0, claude: 72, agy: 12, agy_claude: 32,
  });
  assert.equal(db.prepare("SELECT remaining_percent AS pct FROM node_limit_history WHERE engine = 'codex'").get().pct, 72);
  assert.deepEqual(restored.getLatestRemaining("n", now + 1000), {
    codex: 72, claude: 72, agy: 72, agy_claude: null,
  });
  restored.record("n", "claude", { ok: true, providers: [{ windows: [
    { ...short, remainingPercent: 7, resetAt: now + 9000 },
  ] }] }, now + 2000);
  assert.equal(restored.getLatestRemaining("n", now + 5000).claude, 7);
  restored.forgetNode("n");
  assert.equal(restored.getLatestRemaining("n", now + 5000).claude, null);
});

function installAppResolveHook(t) {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      if (spec.startsWith("/app/")) {
        return next(new URL("./public/" + spec.slice(5), import.meta.url).href, ctx);
      }
      return next(spec, ctx);
    },
  });
  t.after(() => hook.deregister());
}

function makeSnapshot(entries) {
  return entries.map((e) => ({
    nodeId: e.nodeId || "nd5",
    nodeName: e.nodeName || e.nodeId || "nd5",
    online: e.online !== false,
    mine: Boolean(e.mine),
    engine: e.engine,
    remainingPercent: e.remainingPercent === undefined ? 50 : e.remainingPercent,
  }));
}

test("routing-engine evaluates user's agy / claude<30% / max_limit cascade accurately", () => {
  const cfg = defaultRoutingConfig();

  // 1. agy available -> picks agy
  const r1 = evaluateRouting(cfg, makeSnapshot([
    { engine: "agy", remainingPercent: 80 },
    { engine: "codex", remainingPercent: 90 },
    { engine: "claude", remainingPercent: 95 },
  ]));
  assert.equal(r1.selected?.engine, "agy");
  assert.equal(r1.fallback, false);
  assert.equal(r1.trace[0].status, "matched");
  assert.equal(r1.trace[1].status, "skipped");
  assert.equal(r1.trace[2].status, "skipped");

  // 2. agy exhausted (0%), claude 24% (<30%), codex 60% -> step 2 picks codex first
  const r2 = evaluateRouting(cfg, makeSnapshot([
    { engine: "agy", remainingPercent: 0 },
    { engine: "codex", remainingPercent: 60 },
    { engine: "claude", remainingPercent: 24 },
  ]));
  assert.equal(r2.selected?.engine, "codex");
  assert.equal(r2.trace[0].status, "miss");
  assert.equal(r2.trace[1].status, "matched");
  assert.equal(r2.trace[2].status, "skipped");

  // 3. agy exhausted, claude 24% (<30%), codex ALSO 0% -> step 2 falls back to claude
  const r3 = evaluateRouting(cfg, makeSnapshot([
    { engine: "agy", remainingPercent: 0 },
    { engine: "codex", remainingPercent: 0 },
    { engine: "claude", remainingPercent: 24 },
  ]));
  assert.equal(r3.selected?.engine, "claude");
  assert.equal(r3.trace[1].status, "matched");

  // 4. agy exhausted, claude 70% (>=30%), codex 50% -> step 3 max_limit picks claude
  const r4 = evaluateRouting(cfg, makeSnapshot([
    { engine: "agy", remainingPercent: 0 },
    { engine: "codex", remainingPercent: 50 },
    { engine: "claude", remainingPercent: 70 },
  ]));
  assert.equal(r4.selected?.engine, "claude");
  assert.equal(r4.trace[1].status, "miss");
  assert.equal(r4.trace[2].status, "matched");

  // 5. agy exhausted, claude 45% (>=30%), codex 80% -> step 3 max_limit picks codex
  const r5 = evaluateRouting(cfg, makeSnapshot([
    { engine: "agy", remainingPercent: 0 },
    { engine: "codex", remainingPercent: 80 },
    { engine: "claude", remainingPercent: 45 },
  ]));
  assert.equal(r5.selected?.engine, "codex");
  assert.equal(r5.trace[2].status, "matched");
});

test("routing-engine supports negate, weighted percent split, and node/engine constraints", () => {
  const cfg = normalizeRoutingConfig({
    rules: [
      {
        id: "r_neg",
        enabled: true,
        when: { kind: "available", negate: true, target: "agy" },
        then: {
          kind: "percent",
          targets: [
            { engine: "codex", weight: 70 },
            { engine: "claude", weight: 30 },
          ],
        },
      },
      {
        id: "r_agy",
        enabled: true,
        when: { kind: "always" },
        then: { kind: "pick", targets: [{ engine: "agy" }] },
      },
    ],
  });

  const snap = makeSnapshot([
    { nodeId: "nd5", engine: "agy", remainingPercent: 0 },
    { nodeId: "nd5", engine: "codex", remainingPercent: 50 },
    { nodeId: "nd5", engine: "claude", remainingPercent: 80 },
    { nodeId: "nd6", engine: "codex", remainingPercent: 90 },
  ]);

  // roll 0.5 -> 0.5 * 100 = 50 <= 70 -> codex, and picks nd6 (90% > 50%)!
  const pickCdx = evaluateRouting(cfg, snap, { random: () => 0.5 });
  assert.equal(pickCdx.selected?.engine, "codex");
  assert.equal(pickCdx.selected?.nodeId, "nd6");

  // roll 0.8 -> 80 > 70 -> claude on nd5
  const pickCld = evaluateRouting(cfg, snap, { random: () => 0.8 });
  assert.equal(pickCld.selected?.engine, "claude");
  assert.equal(pickCld.selected?.nodeId, "nd5");

  // Fixed node nd5 + auto engine -> codex on nd5 (not nd6)
  const fixedNode = evaluateRouting(cfg, snap, { fixedNodeId: "nd5", random: () => 0.2 });
  assert.equal(fixedNode.selected?.nodeId, "nd5");
  assert.equal(fixedNode.selected?.engine, "codex");

  // Auto node + fixed engine codex -> picks nd6 (higher remaining %)
  const fixedEng = evaluateRouting(cfg, snap, { fixedEngine: "codex", random: () => 0.9 });
  assert.equal(fixedEng.selected?.engine, "codex");
  assert.equal(fixedEng.selected?.nodeId, "nd6");

  // Human-readable summaries
  assert.equal(formatConditionSummary(cfg.rules[0].when), "agy недоступен");
  assert.equal(formatActionSummary(cfg.rules[0].then), "70% cdx · 30% cld");
});

test("routing store persists config and HTTP API + auto dialog/transfer routing work end-to-end", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-routing-test-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const routingPath = path.join(tmpDir, "routing.json");
  const store1 = createRoutingStore({ filePath: routingPath, clock: () => 1700000000000 });
  store1.updateConfig({
    rules: [
      { id: "r1", enabled: true, when: { kind: "limit", target: "claude", op: "<", percent: 40 }, then: { kind: "pick", targets: [{ engine: "codex" }] } },
    ],
  });
  const store2 = createRoutingStore({ filePath: routingPath });
  assert.equal(store2.getConfig().rules.length, 1);
  assert.equal(store2.getConfig().rules[0].when.percent, 40);

  const internalKey = "k".repeat(40);
  const adminOwner = "100001";
  const guestOwner = "100002";

  const makeEngine = (name, modelId) => ({
    name,
    isAvailable: () => true,
    listModels: async () => [{ id: modelId, shortId: modelId, name: modelId, thinkingOptions: ["low", "medium", "high"] }],
    getRateLimits: async () => ({ ok: true }),
  });

  const api = createChatApiServer({
    internalKey,
    dbPath: path.join(tmpDir, "amadeus.db"),
    projectsPath: path.join(tmpDir, "projects.json"),
    routingPath: path.join(tmpDir, "server-routing.json"),
    adminMetaPath: path.join(tmpDir, "admin-users.json"),
    adminTokensPath: path.join(tmpDir, "admin-tokens.json"),
    initialAcl: {
      allowed: [adminOwner, guestOwner],
      rights: {
        [adminOwner]: { admin: true, exec: true, agy: true, codex: true, claude: true },
        [guestOwner]: { admin: false, exec: false, agy: true, codex: true, claude: true },
      },
    },
    codexEngine: makeEngine("codex", "gpt-5.4"),
    agyEngine: makeEngine("agy", "agy/gemini-3-pro"),
    claudeEngine: makeEngine("claude", "claude/sonnet-4-6"),
  });
  await new Promise((resolve) => api.server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => api.server.close(resolve)));
  const port = api.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const reqJson = async (urlPath, { method = "GET", owner = adminOwner, body } = {}) => {
    const res = await fetch(baseUrl + urlPath, {
      method,
      headers: {
        "x-amadeus-internal-key": internalKey,
        "x-amadeus-owner": owner,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, data: await res.json() };
  };

  // Grant adminOwner access to all three engines (codex, agy, claude) on nd1
  const grantRes = await reqJson("/admin/api/users/upsert", {
    method: "POST",
    body: { id: adminOwner, allowed: true, admin: true, exec: true, codex: true, agy: true, claude: true },
  });
  assert.equal(grantRes.status, 200);

  // Non-admin rejected on /admin/api/routing
  const denied = await reqJson("/admin/api/routing", { owner: guestOwner });
  assert.equal(denied.status, 403);

  // Record live limit samples for nd1: agy=0%, claude=20%, codex=75%
  const now = Date.now();
  const agyLimits = (pct) => ({ ok: true, items: [
    { group: "Gemini", label: "weekly", remainingPercent: 95, resetAt: now + 86400_000 },
    { group: "Gemini", label: "5h", remainingPercent: pct, resetAt: now + 3600_000 },
  ] });
  api.nodeLimitHistory.record("nd1", "agy", agyLimits(0), now);
  api.nodeLimitHistory.recordSample("nd1", "claude", 20, { ts: now, resetAt: now + 3600_000 });
  api.nodeLimitHistory.recordSample("nd1", "codex", 75, { ts: now, resetAt: now + 3600_000 });

  // Verify getLatestRemaining ignores expired resetAt
  api.nodeLimitHistory.recordSample("nd9", "agy", 0, { ts: now - 10_000, resetAt: now - 1_000 });
  assert.equal(api.nodeLimitHistory.getLatestRemaining("nd9").agy, null);

  // Admin GET /admin/api/routing returns default config + live snapshot + evaluation
  const getRes = await reqJson("/admin/api/routing");
  assert.equal(getRes.status, 200);
  assert.equal(getRes.data.ok, true);
  assert.equal(getRes.data.config.rules.length, 3);
  assert.equal(getRes.data.evaluation.selected?.engine, "codex");

  // Create dialog with nodeId='auto', engine='auto' -> routes to codex (since agy=0% and claude=20% < 30%)
  const preview = await reqJson("/app/api/sessions/preview-route", {
    method: "POST", body: { nodeId: "auto", engine: "auto", routeRoll: 0.25 },
  });
  assert.deepEqual(preview.data, { nodeId: "nd1", engine: "codex" });
  const pinned = await reqJson("/app/api/sessions/preview-route", {
    method: "POST", body: { nodeId: "auto", engine: "claude" },
  });
  assert.deepEqual(pinned.data, { nodeId: "nd1", engine: "claude" });
  const c1 = await reqJson("/app/api/sessions", {
    method: "POST",
    body: { title: "auto-test-1", nodeId: "auto", engine: "auto", mirrorTelegram: false },
  });
  assert.equal(c1.status, 200);
  assert.equal(c1.data.session.engine, "codex");
  assert.equal(c1.data.session.nodeId, "nd1");

  // Now bump claude to 85% (>30%, > codex 75%) -> auto routes to claude via max_limit!
  api.nodeLimitHistory.recordSample("nd1", "claude", 85, { ts: now + 1000, resetAt: now + 3600_000 });
  const c2 = await reqJson("/app/api/sessions", {
    method: "POST",
    body: { title: "auto-test-2", nodeId: "auto", engine: "auto", mirrorTelegram: false },
  });
  assert.equal(c2.status, 200);
  assert.equal(c2.data.session.engine, "claude");

  // Now bump agy to 50% -> auto routes to agy!
  api.nodeLimitHistory.record("nd1", "agy", agyLimits(50), now + 2000);
  const c3 = await reqJson("/app/api/sessions", {
    method: "POST",
    body: { title: "auto-test-3", nodeId: "auto", engine: "auto", mirrorTelegram: false },
  });
  assert.equal(c3.status, 200);
  assert.equal(c3.data.session.engine, "agy");

  // Transfer c1 with nodeId='auto', engine='auto' -> migrates to agy!
  const tr = await reqJson("/app/api/sessions/transfer", {
    method: "POST",
    body: { sourceKey: c1.data.session.key, nodeId: "auto", engine: "auto" },
  });
  assert.equal(tr.status, 200);
  assert.equal(tr.data.session.engine, "agy");

  // Save custom routing via POST /admin/api/routing forcing claude first
  const postRes = await reqJson("/admin/api/routing", {
    method: "POST",
    body: {
      config: {
        rules: [
          { id: "r_force_cld", enabled: true, when: { kind: "always" }, then: { kind: "pick", targets: [{ engine: "claude" }] } },
        ],
      },
    },
  });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.data.evaluation.selected?.engine, "claude");

  // Project defaults with nodeId='auto' & engine='auto' are saved and inherited
  const projCreate = await reqJson("/app/api/projects", {
    method: "POST",
    body: { name: "auto-proj", defaults: { nodeId: "auto", engine: "auto" } },
  });
  assert.equal(projCreate.status, 200);
  assert.equal(projCreate.data.project.defaults.nodeId, "auto");
  assert.equal(projCreate.data.project.defaults.engine, "auto");

  const cProj = await reqJson("/app/api/sessions", {
    method: "POST",
    body: { title: "from-auto-proj", projectId: projCreate.data.project.id, mirrorTelegram: false },
  });
  assert.equal(cProj.status, 200);
  assert.equal(cProj.data.session.engine, "claude");
});

test("admin-routing 1B UI and client modals render auto controls cleanly", async (t) => {
  installAppResolveHook(t);
  const { buildModalOverlay } = await import("./public/modules/modals.js");
  const PALETTE = {
    background: "#0b0b12",
    foreground: "#e8e8f0",
    muted: "#9898a8",
    dim: "#626274",
    line: "#343444",
    positive: "#86efac",
    amber: "#fbbf24",
    negative: "#f87171",
  };
  const rt = createRoutingState();
  rt.loaded = true;
  rt.savedConfig = defaultRoutingConfig();
  rt.config = defaultRoutingConfig();
  rt.snapshot = makeSnapshot([
    { nodeId: "nd5", engine: "agy", remainingPercent: 0 },
    { nodeId: "nd5", engine: "codex", remainingPercent: 62 },
    { nodeId: "nd5", engine: "claude", remainingPercent: 24 },
  ]);

  const items = [];
  const state = { routing: rt, managed: [{ id: "nd5", name: "nd5", online: true, engines: ["codex", "agy", "claude"] }] };
  const action = (id, x, y, text, onActivate, extra = {}) => ({ id, type: "button", x, y, text, onActivate, ...extra });
  const caption = (id, x, y, width, text, color = PALETTE.muted) => ({ id, type: "text", x, y, width, text, color });
  const rightActions = (arr, rightX, y, btns) => {
    let x = rightX;
    for (let i = btns.length - 1; i >= 0; i--) {
      const w = btns[i].text.length;
      x -= w;
      arr.push({ ...btns[i], x, y });
      x -= 1;
    }
    return x + 1;
  };

  buildRoutingTabItems({
    items,
    state,
    PALETTE,
    boxTopY: 3,
    boxBottomY: 36,
    cols: 96,
    draw: () => {},
    onSave: () => {},
    onRefresh: () => {},
    action,
    caption,
    rightActions,
  });

  const scroll = items.find((i) => i.id === "scroll-routing");
  assert.ok(scroll, "scroll-routing should exist");
  const arrows = scroll.items.filter((i) => i.text === "▼");
  assert.equal(arrows.length, 2, "3 rules should have 2 seamless ▼ transitions");
  const botBorders = scroll.items.filter((i) => String(i.id || "").endsWith("-bot"));
  assert.equal(botBorders.length, 3);
  for (const b of botBorders) {
    assert.ok(b.text.includes("┴"), "card bottom border uses ┴");
    assert.ok(!b.text.includes("┼"), "card bottom border does not use ┼");
  }

  // Default live mode: no "итог", no node/engine auto filters, single [тест] button, no test controls visible
  assert.equal(items.find((i) => i.id === "rt-result"), undefined);
  assert.equal(items.find((i) => i.id === "rt-filter-node"), undefined);
  assert.equal(items.find((i) => i.id === "rt-filter-eng"), undefined);
  assert.equal(items.find((i) => i.id === "rt-test")?.text, "[тест]");
  assert.equal(items.some((i) => String(i.id || "").startsWith("rt-ov-")), false);

  // Toggle test mode -> single button switches to [живые данные] and test controls appear at bottom
  items.find((i) => i.id === "rt-test").onActivate();
  const itemsTest = [];
  buildRoutingTabItems({
    items: itemsTest,
    state,
    PALETTE,
    boxTopY: 3,
    boxBottomY: 36,
    cols: 96,
    draw: () => {},
    onSave: () => {},
    onRefresh: () => {},
    action,
    caption,
    rightActions,
  });
  assert.equal(itemsTest.find((i) => i.id === "rt-test")?.text, "[живые данные]");
  const ovItems = itemsTest.filter((i) => String(i.id || "").startsWith("rt-ov-"));
  assert.equal(ovItems.length, 3);
  const testScroll = itemsTest.find((i) => i.id === "scroll-routing");
  for (const ov of ovItems) {
    assert.equal(ov.y, 35, "test controls sit on the bottom row of box-main");
    assert.ok(ov.y >= testScroll.y + testScroll.height, "test controls are below scroll-routing");
  }
  // Toggle back to live data -> test controls disappear again
  itemsTest.find((i) => i.id === "rt-test").onActivate();
  assert.equal(rt.testMode, false);

  // Click step 2 to expand in-place editing
  const step2Btn = scroll.items.find((i) => i.id === "rt-c-r_claude_low-cond");
  assert.ok(step2Btn);
  step2Btn.onActivate();
  assert.equal(rt.selectedRuleId, "r_claude_low");

  const itemsExpanded = [];
  buildRoutingTabItems({
    items: itemsExpanded,
    state,
    PALETTE,
    boxTopY: 3,
    boxBottomY: 36,
    cols: 96,
    draw: () => {},
    onSave: () => {},
    onRefresh: () => {},
    action,
    caption,
    rightActions,
  });
  const scrollExp = itemsExpanded.find((i) => i.id === "scroll-routing");
  assert.ok(scrollExp.items.some((i) => i.id === "rt-e-r_claude_low-wkind"), "in-place condition editor should open");
  assert.ok(scrollExp.items.some((i) => i.id === "rt-e-r_claude_low-tkind"), "in-place action editor should open");

  // Client new-project modal shows [нода:авто] and [движок:авто]
  const clientState = {
    cols: 90,
    rows: 32,
    me: { codexEnabled: true, agyEnabled: true, claudeEnabled: true, devices: [] },
    nodes: [
      { id: "nd5", name: "nd5", online: true, mine: true, engines: ["codex", "agy", "claude"] },
      { id: "nd6", name: "nd6", online: true, mine: false, engines: ["codex", "claude"] },
    ],
    models: [{ id: "gpt-5.4", shortId: "gpt-5.4", thinkingOptions: ["medium", "high"] }],
    nodeModels: { nd5: [{ id: "gpt-5.4", shortId: "gpt-5.4", thinkingOptions: ["medium", "high"] }] },
    projects: [],
    modal: { kind: "new-project", nodeId: "auto", engine: "auto", title: "", projectId: "", model: "", thinkingLevel: "" },
  };
  const overlay = buildModalOverlay({
    state: clientState,
    draw: () => {},
    createProject: async () => {},
  }, clientState.modal);
  assert.ok(overlay);
  const npNode = overlay.items.find((i) => i.id === "np-node");
  const npEng = overlay.items.find((i) => i.id === "np-engine");
  const npModel = overlay.items.find((i) => i.id === "np-model");
  assert.equal(npNode?.text, "[нода:авто]");
  assert.equal(npEng?.text, "[движок:авто]");
  assert.equal(npModel?.text, "[модель:авто]");
  assert.equal(npModel?.disabled, true);
  const requests = [];
  const renderHint = () => buildModalOverlay({
    state: clientState, draw: () => {},
    api: async (url, opts) => {
      assert.equal(url, "/app/api/sessions/preview-route");
      const body = JSON.parse(opts.body);
      requests.push(body);
      return { nodeId: body.nodeId === "auto" ? "nd5" : body.nodeId, engine: "codex" };
    },
  }).items.find((i) => i.id === "np-hint").text;
  assert.equal(renderHint(), "выбор маршрута…");
  await new Promise(setImmediate);
  assert.equal(renderHint(), "будет выбран codex · nd5");
  clientState.modal.nodeId = "nd6";
  renderHint();
  await new Promise(setImmediate);
  assert.equal(renderHint(), "будет выбран codex · nd6");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].routeRoll, requests[1].routeRoll);
  assert.ok(npNode.options.some((o) => o.text.includes("авто")));
  assert.ok(npEng.options.some((o) => o.text.includes("авто")));
});

test("Telegram poller defaults new chats to auto routing and provides /settings menu with node/engine/model/think/defaults", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-tg-settings-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const internalKey = "t".repeat(40);
  const owner = "200001";
  const tgCalls = [];
  const mockFetch = async (url, opts = {}) => {
    const method = String(url).split("/").pop();
    const body = opts.body ? JSON.parse(opts.body) : {};
    tgCalls.push({ method, body });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: 500 + tgCalls.length } }),
    };
  };

  const makeEngine = (name, modelId) => ({
    name,
    isAvailable: () => true,
    listModels: async () => [{ id: modelId, shortId: modelId, name: modelId, thinkingOptions: ["low", "medium", "high"] }],
    getRateLimits: async () => ({ ok: true }),
    async runTurn({ onThreadReady }) {
      onThreadReady({ engineThreadId: `${name}-thr-1`, engineCwd: "/repo" });
      return { status: "complete", text: `ok-${name}` };
    },
  });

  const app = createChatApiServer({
    internalKey,
    botToken: "123456:TESTTOKEN_ABCDEFGHIJKLMNO",
    fetchImpl: mockFetch,
    dbPath: path.join(tmpDir, "amadeus.db"),
    projectsPath: path.join(tmpDir, "projects.json"),
    routingPath: path.join(tmpDir, "routing.json"),
    adminMetaPath: path.join(tmpDir, "admin-users.json"),
    adminTokensPath: path.join(tmpDir, "admin-tokens.json"),
    initialAcl: {
      allowed: [owner],
      rights: { [owner]: { admin: true, exec: true } },
    },
    codexEngine: makeEngine("codex", "gpt-5.4"),
    agyEngine: makeEngine("agy", "agy/gemini-4-neon"),
    claudeEngine: makeEngine("claude", "claude/sonnet-4-6"),
  });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  const port = app.server.address().port;
  const reqJson = async (urlPath, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: "POST",
      headers: {
        "x-amadeus-internal-key": internalKey,
        "x-amadeus-owner": owner,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return res.json();
  };

  // Grant all 3 engines and explicitly set OLD concrete ungroupedDefaults (codex) to verify TG overrides to auto!
  await reqJson("/admin/api/users/upsert", {
    id: owner,
    allowed: true,
    admin: true,
    exec: true,
    codex: true,
    agy: true,
    claude: true,
  });
  await reqJson("/app/api/projects/ungrouped-defaults", { nodeId: "nd1", engine: "codex" });

  // Live limits: agy=80%, codex=60%, claude=50% -> default routing rule #1 picks agy!
  const now = Date.now();
  app.nodeLimitHistory.recordSample("nd1", "agy", 80, { ts: now, resetAt: now + 3600_000 });
  app.nodeLimitHistory.recordSample("nd1", "codex", 60, { ts: now, resetAt: now + 3600_000 });
  app.nodeLimitHistory.recordSample("nd1", "claude", 50, { ts: now, resetAt: now + 3600_000 });

  const mkMsg = (text, threadId = 0, id = 1) => ({
    update_id: id,
    message: {
      message_id: id,
      ...(threadId ? { message_thread_id: threadId } : {}),
      from: { id: Number(owner), is_bot: false, username: "boss" },
      chat: { id: Number(owner), type: "private" },
      text,
    },
  });
  const mkCb = (data, threadId = 0, messageId = 501, id = 10) => ({
    update_id: id,
    callback_query: {
      id: `cb_${id}`,
      from: { id: Number(owner), is_bot: false, username: "boss" },
      message: {
        message_id: messageId,
        ...(threadId ? { message_thread_id: threadId } : {}),
        chat: { id: Number(owner), type: "private" },
      },
      data,
    },
  });

  // 1. /new in TG creates an auto-routed session -> picks agy despite ungroupedDefaults=codex!
  await app.telegramPoller.processUpdate(mkMsg("/new", 42, 1));
  const sess1 = app.db.findSessionByTgThread(owner, 42);
  assert.ok(sess1);
  assert.equal(sess1.engine, "agy");

  // 2. /settings shows main inline menu with node, engine, model, think, and new-chat defaults
  await app.telegramPoller.processUpdate(mkMsg("/settings", 42, 2));
  const setMsg = tgCalls.filter((c) => c.method === "sendMessage").at(-1);
  assert.match(setMsg.body.text, /настройки чата/);
  assert.match(setMsg.body.text, /новые чаты тг: авто · авто/);
  const flatCbs = setMsg.body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.deepEqual(flatCbs, [
    "amadeus:set:node",
    "amadeus:set:engine",
    "amadeus:set:model",
    "amadeus:set:think",
    "amadeus:set:defaults",
  ]);

  // 3. Switch engine via /settings submenu -> in-place transfer to claude on same sessionKey
  await app.telegramPoller.processUpdate(mkCb("amadeus:set:engine", 42, 502, 3));
  const engMenu = tgCalls.filter((c) => c.method === "editMessageText").at(-1);
  assert.ok(engMenu.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === "amadeus:set:engine:auto"));
  assert.ok(engMenu.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === "amadeus:set:engine:claude"));
  assert.ok(engMenu.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === "amadeus:set:main"));

  await app.telegramPoller.processUpdate(mkCb("amadeus:set:engine:claude", 42, 502, 4));
  const afterEng = app.db.findSessionByTgThread(owner, 42);
  assert.equal(afterEng.key, sess1.key);
  assert.equal(afterEng.engine, "claude");

  // 4. Switch think level via /settings submenu -> keeps back button
  await app.telegramPoller.processUpdate(mkCb("amadeus:set:think", 42, 502, 5));
  await app.telegramPoller.processUpdate(mkCb("amadeus:sthink:high", 42, 502, 6));
  assert.equal(app.db.findSessionByTgThread(owner, 42).thinkingLevel, "high");
  const thinkEdit = tgCalls.filter((c) => c.method === "editMessageText").at(-1);
  assert.ok(thinkEdit.body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === "amadeus:set:main"));

  // 5. Switch TG new-chat default engine to codex, then verify /new in another topic picks codex, then reset back to auto
  await app.telegramPoller.processUpdate(mkCb("amadeus:set:defeng:codex", 42, 502, 7));
  await app.telegramPoller.processUpdate(mkMsg("/new", 43, 8));
  assert.equal(app.db.findSessionByTgThread(owner, 43).engine, "codex");

  await app.telegramPoller.processUpdate(mkCb("amadeus:set:defreset", 42, 502, 9));
  await app.telegramPoller.processUpdate(mkMsg("/new", 44, 10));
  assert.equal(app.db.findSessionByTgThread(owner, 44).engine, "agy");
});
