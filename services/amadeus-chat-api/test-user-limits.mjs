import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createAmadeusDb } from "./db.mjs";
import { createChatApiServer } from "./server.mjs";
import {
  DEFAULT_USER_LIMITS,
  WINDOW_5H_MS,
  WINDOW_7D_MS,
  computeFinalTurnUnits,
  createUserLimitsService,
  isExpensiveModel,
  isExpensiveThinking,
} from "./user-limits.mjs";

const INTERNAL_KEY = "k".repeat(48);
const ADMIN_OWNER = "332387588";
const USER_OWNER = "187882872";

function makeTempDir(prefix = "amadeus-limits-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeOpenClawConfig() {
  return {
    agents: {
      defaults: {
        model: { primary: "openai/gpt-6.1-sol" },
        thinkingDefault: "medium",
      },
    },
    bindings: [
      {
        type: "route",
        agentId: "admin",
        match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: ADMIN_OWNER } },
      },
      {
        type: "route",
        agentId: "main",
        match: { channel: "telegram", accountId: "default" },
      },
    ],
    commands: { allowFrom: { telegram: [ADMIN_OWNER, USER_OWNER] } },
    channels: {
      telegram: {
        allowFrom: [ADMIN_OWNER, USER_OWNER],
        accounts: {
          default: {
            botToken: "123456:TEST_BOT_TOKEN",
            allowFrom: [ADMIN_OWNER, USER_OWNER],
          },
        },
      },
    },
  };
}

async function apiCall(port, method, urlPath, { owner = ADMIN_OWNER, body = undefined } = {}) {
  const headers = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": owner,
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function makeFakeEngines() {
  const codexModels = [
    {
      id: "openai/gpt-6.1-sol",
      shortId: "gpt-6.1-sol",
      name: "GPT-6.1-Sol",
      provider: "openai",
      engine: "codex",
      reasoning: true,
      thinkingOptions: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      isDefault: true,
    },
    {
      id: "openai/gpt-6-luna",
      shortId: "gpt-6-luna",
      name: "GPT-6-Luna",
      provider: "openai",
      engine: "codex",
      reasoning: true,
      thinkingOptions: ["low", "medium", "high"],
    },
  ];
  const agyModels = [
    {
      id: "agy/gemini-4-neon",
      shortId: "agy:gemini-4-neon",
      name: "AGY · Gemini 4 Neon",
      provider: "agy",
      engine: "agy",
      reasoning: true,
      thinkingOptions: ["low", "medium", "high", "xhigh", "max"],
    },
    {
      id: "agy/gemini-4-carbon",
      shortId: "agy:gemini-4-carbon",
      name: "AGY · Gemini 4 Carbon",
      provider: "agy",
      engine: "agy",
      reasoning: true,
      thinkingOptions: ["low", "medium", "high", "xhigh", "max"],
    },
    {
      id: "agy/gemini-pro-orchestrator",
      shortId: "agy:orchestrator",
      name: "AGY · Orchestrator (Carbon)",
      provider: "agy",
      engine: "agy",
      reasoning: true,
      thinkingOptions: ["low", "medium", "high", "xhigh"],
    },
  ];

  const codexEngine = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => codexModels,
    getRateLimits: async () => ({
      ok: true,
      updatedAt: Date.now(),
      providers: [{ provider: "openai", displayName: "Codex", plan: "pro", windows: [{ label: "5h", remainingPercent: 88, resetAt: Date.now() + 3600_000 }] }],
    }),
    runTurn: async ({ onTokenUsage }) => {
      onTokenUsage?.({ contextUsed: 40_000, contextLimit: 200_000, inputTokens: 15_000, outputTokens: 1_200 });
      return { status: "complete", text: "ok codex", engineThreadId: "thr_c1", engineTurnId: "t1", tools: [], execs: [], diffs: [], generatedPaths: [] };
    },
    abortTurn: async () => false,
    shutdownAll: () => {},
  };

  const agyEngine = {
    name: "agy",
    isAvailable: () => true,
    listModels: async () => agyModels,
    getRateLimits: async () => ({
      ok: true,
      updatedAt: Date.now(),
      items: [{ group: "Gemini", label: "5h", remainingPercent: 77, resetAt: Date.now() + 3600_000 }],
    }),
    runTurn: async ({ onTokenUsage }) => {
      onTokenUsage?.({ contextUsed: 30_000, contextLimit: 1_000_000 });
      return { status: "complete", text: "ok agy", engineThreadId: "thr_a1", engineTurnId: "", tools: ["read_file"], execs: [], diffs: [], generatedPaths: [] };
    },
    abortTurn: async () => false,
    shutdownAll: () => {},
  };

  return { codexEngine, agyEngine };
}

test("user-limits: expensive classification & honest cost weighting", () => {
  assert.equal(isExpensiveModel("agy", "agy/gemini-4-carbon"), true);
  assert.equal(isExpensiveModel("agy", "agy/gemini-pro-orchestrator"), true);
  assert.equal(isExpensiveModel("agy", "agy/gemini-4-neon"), false);
  assert.equal(isExpensiveModel("codex", "openai/gpt-6.1-sol"), false);
  assert.equal(isExpensiveModel("codex", "openai/gpt-6.3-astra"), false);

  assert.equal(isExpensiveThinking("codex", "xhigh"), false);
  assert.equal(isExpensiveThinking("codex", "max"), true);
  assert.equal(isExpensiveThinking("codex", "ultra"), true);
  assert.equal(isExpensiveThinking("codex", "persistent"), true);
  assert.equal(isExpensiveThinking("agy", "high"), false);
  assert.equal(isExpensiveThinking("agy", "xhigh"), true);
  assert.equal(isExpensiveThinking("agy", "max"), true);

  const lightCost = computeFinalTurnUnits({ engine: "codex", model: "openai/gpt-6-luna", thinkingLevel: "low", contextUsed: 10_000, inputTokens: 5_000, outputTokens: 300 });
  const stdCost = computeFinalTurnUnits({ engine: "codex", model: "openai/gpt-6.1-sol", thinkingLevel: "medium", contextUsed: 20_000, inputTokens: 10_000, outputTokens: 500 });
  const heavyEffortCost = computeFinalTurnUnits({ engine: "codex", model: "openai/gpt-6.1-sol", thinkingLevel: "xhigh", contextUsed: 20_000, inputTokens: 10_000, outputTokens: 500 });
  const persistentEffortCost = computeFinalTurnUnits({ engine: "codex", model: "openai/gpt-6.3-astra", thinkingLevel: "persistent", contextUsed: 20_000, inputTokens: 10_000, outputTokens: 500 });
  const hugeCtxCost = computeFinalTurnUnits({ engine: "codex", model: "openai/gpt-6.1-sol", thinkingLevel: "medium", contextUsed: 256_000, inputTokens: 10_000, outputTokens: 500 });
  const carbonCost = computeFinalTurnUnits({ engine: "agy", model: "agy/gemini-4-carbon", thinkingLevel: "high", contextUsed: 120_000, toolCalls: 4, outputChars: 2000 });
  const neonCost = computeFinalTurnUnits({ engine: "agy", model: "agy/gemini-4-neon", thinkingLevel: "high", contextUsed: 120_000, toolCalls: 4, outputChars: 2000 });

  assert.ok(lightCost < stdCost, `expected light (${lightCost}) < std (${stdCost})`);
  assert.ok(heavyEffortCost > stdCost, `expected xhigh (${heavyEffortCost}) > medium (${stdCost})`);
  assert.ok(persistentEffortCost > heavyEffortCost, `expected persistent (${persistentEffortCost}) > xhigh (${heavyEffortCost})`);
  assert.ok(hugeCtxCost > stdCost, `expected 256k ctx (${hugeCtxCost}) > 20k ctx (${stdCost})`);
  assert.ok(carbonCost > neonCost * 2, `expected carbon (${carbonCost}) > 2x neon (${neonCost})`);
});

test("user-limits: rolling 5h & 7d windows, combined codex+agy bar, ledger survives session deletion", () => {
  const dir = makeTempDir();
  let now = 1_800_000_000_000;
  const db = createAmadeusDb({ dbPath: path.join(dir, "amadeus.db") });
  const cfg = { enabled: true, codexMax: 20, agyMax: 10, allowExpensive: false }; // 5h caps: codex=4, agy=2
  const ul = createUserLimitsService({
    db,
    adminService: { getUserLimits: () => cfg },
    clock: () => now,
  });

  // Create a session and log usage, then delete the session — ledger must stay intact!
  const sess = db.createSession(USER_OWNER, { engine: "codex", title: "temp", model: "openai/gpt-6.1-sol" });
  ul.recordTurnStart({ runId: "r1", owner: USER_OWNER, sessionKey: sess.key, engine: "codex", model: "openai/gpt-6.1-sol", thinkingLevel: "medium" });
  db.updateUsageLedger("r1", { status: "complete", units: 2, finishedAt: now }); // 2/4 = 50% of 5h, 2/20 = 10% of 7d
  db.deleteSession(sess.key, USER_OWNER);

  // Add an AGY turn contributing the other 50% of 5h (1 / 2 = 50%)
  now += 60_000;
  ul.recordTurnStart({ runId: "r2", owner: USER_OWNER, sessionKey: "s2", engine: "agy", model: "agy/gemini-4-neon", thinkingLevel: "medium" });
  db.updateUsageLedger("r2", { status: "complete", units: 1, finishedAt: now }); // 1/2 = 50% of 5h, 1/10 = 10% of 7d

  const snap1 = ul.getSnapshot(USER_OWNER);
  assert.equal(snap1.fiveHour.usedPercent, 100);
  assert.equal(snap1.fiveHour.remainingPercent, 0);
  assert.equal(snap1.fiveHour.blocked, true);
  assert.equal(snap1.weekly.usedPercent, 20);
  assert.equal(snap1.weekly.codexUsed, 2);
  assert.equal(snap1.weekly.agyUsed, 1);

  assert.throws(
    () => ul.checkTurnAllowed(USER_OWNER, { engine: "codex", model: "openai/gpt-6.1-sol", thinkingLevel: "medium" }),
    (err) => err.status === 429 && err.window === "5h"
  );

  // Advance just past r1's 5h expiry -> 5h drops to 50%, unblocked!
  now = 1_800_000_000_000 + WINDOW_5H_MS + 1000;
  const snap2 = ul.getSnapshot(USER_OWNER);
  assert.equal(snap2.fiveHour.usedPercent, 50);
  assert.equal(snap2.fiveHour.blocked, false);
  assert.equal(snap2.weekly.usedPercent, 20);

  // Advance past 7d -> both windows reset to 0%, yet rows still exist in usage_ledger!
  now += WINDOW_7D_MS;
  const snap3 = ul.getSnapshot(USER_OWNER);
  assert.equal(snap3.weekly.usedPercent, 0);
  const allRows = db.listUsageLedgerSince(USER_OWNER, 0);
  assert.equal(allRows.length, 2);

  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("user-limits integration: admin toggle, personal-only limits tab, expensive gate, and 429 enforcement", async () => {
  const dir = makeTempDir();
  let now = 1_800_000_000_000;
  const { codexEngine, agyEngine } = makeFakeEngines();

  const inst = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    openclawConfigPath: path.join(dir, "openclaw.json"),
    openclawDir: dir,
    vmOpts: { userBase: path.join(dir, "repos") },
    dbPath: path.join(dir, "amadeus.db"),
    adminMetaPath: path.join(dir, "admin-users.json"),
    adminTokensPath: path.join(dir, "admin-tokens.json"),
    loginCodesPath: path.join(dir, "login-codes.json"),
    accessRequestsPath: path.join(dir, "access-requests.json"),
    selfChatPath: path.join(dir, "self-chat.json"),
    projectsPath: path.join(dir, "projects.json"),
    artifactsPath: path.join(dir, "artifacts.json"),
    internalKey: INTERNAL_KEY,
    clock: () => now,
    codexEngine,
    agyEngine,
    enableTelegramPoller: false,
    pilot: async () => ({ devices: [], bindings: [] }),
  });

  await new Promise((r) => inst.server.listen(0, "127.0.0.1", r));
  const port = inst.server.address().port;

  try {
    // 1. Admin enables AGY + restricts USER_OWNER with tight cap (codexMax=5 => 5h=1, agyMax=5 => 5h=1) and allowExpensive=false
    const up = await apiCall(port, "POST", "/admin/api/users/upsert", {
      owner: ADMIN_OWNER,
      body: {
        id: USER_OWNER,
        agy: true,
        limits: { enabled: true, codexMax: 5, agyMax: 5, allowExpensive: false },
      },
    });
    assert.equal(up.status, 200);
    const uRow = up.data.users.find((u) => u.id === USER_OWNER);
    assert.equal(uRow.limits.enabled, true);
    assert.equal(uRow.limits.codexMax, 5);
    assert.equal(uRow.limits.allowExpensive, false);

    // 2. /app/api/me exposes limitsRestricted=true
    const me = await apiCall(port, "GET", "/app/api/me", { owner: USER_OWNER });
    assert.equal(me.status, 200);
    assert.equal(me.data.limitsRestricted, true);
    assert.equal(me.data.allowExpensiveModels, false);

    // 3. /app/api/models hides carbon models and caps thinking options
    const mods = await apiCall(port, "GET", "/app/api/models", { owner: USER_OWNER });
    assert.equal(mods.status, 200);
    assert.equal(mods.data.models.some((m) => m.id.includes("carbon") || m.id === "agy/gemini-pro-orchestrator"), false);
    const sol = mods.data.models.find((m) => m.id === "openai/gpt-6.1-sol");
    assert.deepEqual(sol.thinkingOptions, ["low", "medium", "high", "xhigh"]);
    const neon = mods.data.models.find((m) => m.id === "agy/gemini-4-neon");
    assert.deepEqual(neon.thinkingOptions, ["low", "medium", "high"]);

    // 4. /app/api/limits returns ONLY personal limits (no global codex/agy/whisper/tts)
    const lims = await apiCall(port, "GET", "/app/api/limits", { owner: USER_OWNER });
    assert.equal(lims.status, 200);
    assert.equal(lims.data.restricted, true);
    assert.equal(lims.data.codex, undefined);
    assert.equal(lims.data.agy, undefined);
    assert.equal(lims.data.whisper, undefined);
    assert.equal(lims.data.tts, undefined);
    assert.equal(lims.data.personal.personalLimits.windows.length, 2);
    assert.equal(lims.data.personal.personalLimits.windows[0].remainingPercent, 100);

    // 5. Creating dialog with carbon or max thinking is rejected with 403
    const badCarbon = await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { engine: "agy", model: "agy/gemini-4-carbon", mirrorTelegram: false },
    });
    assert.equal(badCarbon.status, 403);

    const badThink = await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { engine: "codex", model: "openai/gpt-6.1-sol", thinkingLevel: "ultra", mirrorTelegram: false },
    });
    assert.equal(badThink.status, 403);

    // 6. Create valid codex dialog, send 1 turn (exhausts 5h cap of 1 unit), second turn gets 429!
    const created = await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { engine: "codex", model: "openai/gpt-6.1-sol", thinkingLevel: "medium", mirrorTelegram: false },
    });
    assert.equal(created.status, 200);
    const sk = created.data.session.key;

    const turn1 = await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: USER_OWNER,
      body: { sessionKey: sk, message: "hello" },
    });
    assert.equal(turn1.status, 200);
    await new Promise((r) => setTimeout(r, 50));

    // Patching to ultra or persistent is rejected
    const badPatch = await apiCall(port, "POST", "/app/api/sessions/patch", {
      owner: USER_OWNER,
      body: { sessionKey: sk, thinkingLevel: "ultra" },
    });
    assert.equal(badPatch.status, 403);

    const badPersistentPatch = await apiCall(port, "POST", "/app/api/sessions/patch", {
      owner: USER_OWNER,
      body: { sessionKey: sk, thinkingLevel: "persistent" },
    });
    assert.equal(badPersistentPatch.status, 403);

    // Second turn blocked with 429 (5h cap reached)
    const turn2 = await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: USER_OWNER,
      body: { sessionKey: sk, message: "second" },
    });
    assert.equal(turn2.status, 429);

    // Telegram /internal/telegram/limits returns personal-only report (no global Codex pro plan)
    const tgLim = await apiCall(port, "POST", "/internal/telegram/limits", {
      owner: ADMIN_OWNER,
      body: { owner: USER_OWNER },
    });
    assert.equal(tgLim.status, 200);
    assert.ok(tgLim.data.text.includes("личные лимиты"));
    assert.ok(!tgLim.data.text.includes("Codex (pro)"));

    // Admin still sees default unrestricted limits for ADMIN_OWNER
    const adminLims = await apiCall(port, "GET", "/app/api/limits", { owner: ADMIN_OWNER });
    assert.equal(adminLims.status, 200);
    assert.equal(adminLims.data.restricted, undefined);
    assert.equal(adminLims.data.codex.ok, true);
    assert.equal(DEFAULT_USER_LIMITS.codexMax, 1900);

    // 7. Admin disables Codex access while keeping AGY enabled (and removes usage limits to isolate engine gating)
    const disCodex = await apiCall(port, "POST", "/admin/api/users/upsert", {
      owner: ADMIN_OWNER,
      body: { id: USER_OWNER, codex: false, agy: true, limits: { enabled: false } },
    });
    assert.equal(disCodex.status, 200);
    const uCodexOff = disCodex.data.users.find((u) => u.id === USER_OWNER);
    assert.equal(uCodexOff.codex, false);
    assert.equal(uCodexOff.agy, true);

    const meOff = await apiCall(port, "GET", "/app/api/me", { owner: USER_OWNER });
    assert.equal(meOff.status, 200);
    assert.equal(meOff.data.codexEnabled, false);
    assert.equal(meOff.data.agyEnabled, true);

    const modsOff = await apiCall(port, "GET", "/app/api/models", { owner: USER_OWNER });
    assert.equal(modsOff.status, 200);
    assert.equal(modsOff.data.codexEnabled, false);
    assert.equal(modsOff.data.models.some((m) => m.engine === "codex"), false);
    assert.equal(modsOff.data.models.some((m) => m.engine === "agy"), true);

    // Explicit codex dialog creation rejected with 403
    const badCodexCreate = await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { engine: "codex", mirrorTelegram: false },
    });
    assert.equal(badCodexCreate.status, 403);

    // Existing codex dialog cannot run turns once codex is disabled
    const badCodexSend = await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: USER_OWNER,
      body: { sessionKey: sk, message: "blocked codex" },
    });
    assert.equal(badCodexSend.status, 403);

    // Default dialog creation without engine falls back cleanly to AGY
    const autoAgy = await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { mirrorTelegram: false },
    });
    assert.equal(autoAgy.status, 200);
    assert.equal(autoAgy.data.session.engine, "agy");

    // Re-enabling codex restores access
    const enCodex = await apiCall(port, "POST", "/admin/api/users/upsert", {
      owner: ADMIN_OWNER,
      body: { id: USER_OWNER, codex: true },
    });
    assert.equal(enCodex.status, 200);
    assert.equal(enCodex.data.users.find((u) => u.id === USER_OWNER).codex, true);

    // 8. Independent checkboxes: restrictModels=true WITHOUT quota limits (enabled=false)
    const modOnly = await apiCall(port, "POST", "/admin/api/users/upsert", {
      owner: ADMIN_OWNER,
      body: { id: USER_OWNER, limits: { enabled: false, restrictModels: true } },
    });
    assert.equal(modOnly.status, 200);
    const uModOnly = modOnly.data.users.find((u) => u.id === USER_OWNER);
    assert.equal(uModOnly.limits.enabled, false);
    assert.equal(uModOnly.limits.restrictModels, true);
    assert.equal(uModOnly.limits.allowExpensive, false);

    const meModOnly = await apiCall(port, "GET", "/app/api/me", { owner: USER_OWNER });
    assert.equal(meModOnly.data.limitsRestricted, false);
    assert.equal(meModOnly.data.allowExpensiveModels, false);

    // Global limits remain visible (no quota cap), yet carbon/ultra are hidden & rejected with 403
    const limsModOnly = await apiCall(port, "GET", "/app/api/limits", { owner: USER_OWNER });
    assert.equal(limsModOnly.status, 200);
    assert.equal(limsModOnly.data.restricted, undefined);
    assert.equal(limsModOnly.data.codex.ok, true);

    const modsModOnly = await apiCall(port, "GET", "/app/api/models", { owner: USER_OWNER });
    assert.equal(modsModOnly.data.models.some((m) => m.id.includes("carbon")), false);
    const badCarbonModOnly = await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { engine: "agy", model: "agy/gemini-4-carbon", mirrorTelegram: false },
    });
    assert.equal(badCarbonModOnly.status, 403);

    // Sending turns is NOT blocked with 429 even though 5h usage already exceeded 1 unit earlier!
    const okTurnModOnly = await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: USER_OWNER,
      body: { sessionKey: sk, message: "allowed without quota cap" },
    });
    assert.equal(okTurnModOnly.status, 200);
    await new Promise((r) => setTimeout(r, 50));

    // 9. Independent checkboxes: quota limits enabled=true WITHOUT model restriction (restrictModels=false)
    const quotaOnly = await apiCall(port, "POST", "/admin/api/users/upsert", {
      owner: ADMIN_OWNER,
      body: { id: USER_OWNER, limits: { enabled: true, restrictModels: false, codexMax: 500, agyMax: 500 } },
    });
    assert.equal(quotaOnly.status, 200);
    const uQuotaOnly = quotaOnly.data.users.find((u) => u.id === USER_OWNER);
    assert.equal(uQuotaOnly.limits.enabled, true);
    assert.equal(uQuotaOnly.limits.restrictModels, false);
    assert.equal(uQuotaOnly.limits.allowExpensive, true);

    const meQuotaOnly = await apiCall(port, "GET", "/app/api/me", { owner: USER_OWNER });
    assert.equal(meQuotaOnly.data.limitsRestricted, true);
    assert.equal(meQuotaOnly.data.allowExpensiveModels, true);

    const modsQuotaOnly = await apiCall(port, "GET", "/app/api/models", { owner: USER_OWNER });
    assert.equal(modsQuotaOnly.data.models.some((m) => m.id === "agy/gemini-4-carbon"), true);
    const okCarbonQuotaOnly = await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { engine: "agy", model: "agy/gemini-4-carbon", thinkingLevel: "max", mirrorTelegram: false },
    });
    assert.equal(okCarbonQuotaOnly.status, 200);
  } finally {
    await new Promise((r) => inst.server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
