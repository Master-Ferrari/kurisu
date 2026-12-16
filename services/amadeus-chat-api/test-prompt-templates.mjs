import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { createAmadeusDb } from "./db.mjs";
import {
  AMADEUS_HINT,
  DEFAULT_PROMPT_HASHES,
  DEFAULT_PROMPT_TEMPLATES,
  MEDIA_HINT,
  PERSONA_HINT,
  PROMPT_TAGS,
  QUESTIONS_HINT,
  STEPS_HINT,
  hashPromptTemplate,
  normalizePromptTemplates,
  renderPromptTemplate,
} from "./public/modules/prompt-templates.js";
import { buildPromptTemplatesModal } from "./public/modules/prompt-modal.js";
import { formatPromptText } from "./sandbox.mjs";
import { createChatApiServer } from "./server.mjs";

const OWNER_A = "364441411";
const OWNER_B = "364441412";
const INTERNAL_KEY = "p".repeat(48);

function apiCall(port, method, reqPath, { owner = OWNER_A, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          "x-amadeus-internal-key": INTERNAL_KEY,
          "x-amadeus-owner": owner,
          ...(payload !== null
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode, data: JSON.parse(text || "{}") });
          } catch {
            resolve({ status: res.statusCode, data: text });
          }
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test("prompt templates default start/step matches legacy behavior and deduplicates context", () => {
  const session = {
    owner: OWNER_A,
    workspace: { mode: "none" },
    autoTitle: true,
    readOnly: false,
  };
  const workspaceEnv = {
    mcpAmadeus: { name: "amadeus" },
    workspaceHint: "[Amadeus VM workspace: /repo]",
    senderPc: "pc1",
    mcpCatalog: [["plugins", "desc", "Amadeus", false]],
    mounts: [],
  };

  let savedCtx = null;
  const startPrompt = formatPromptText({
    text: "привет",
    threadId: "t1",
    session,
    workspaceEnv,
    showSteps: true,
    previousPromptContext: null,
    onPromptContext: (ctx) => {
      savedCtx = ctx;
    },
  });

  assert.ok(savedCtx && savedCtx.threadId === "t1");
  assert.ok(DEFAULT_PROMPT_TEMPLATES.start.includes(AMADEUS_HINT));
  assert.ok(DEFAULT_PROMPT_TEMPLATES.start.includes(PERSONA_HINT));
  assert.ok(DEFAULT_PROMPT_TEMPLATES.start.includes(MEDIA_HINT));
  assert.ok(DEFAULT_PROMPT_TEMPLATES.start.includes(QUESTIONS_HINT));
  assert.deepEqual(
    PROMPT_TAGS.map((t) => t.id),
    ["шаги", "автоназвание", "среда", "пк", "мсп", "файлы", "сообщение"]
  );
  assert.ok(startPrompt.includes("[амадеус это моя утилита"));
  assert.ok(startPrompt.includes(PERSONA_HINT));
  assert.ok(startPrompt.includes(QUESTIONS_HINT));
  assert.ok(startPrompt.includes("amadeus.update_steps"));
  assert.ok(startPrompt.includes("amadeus.suggest_chat_title"));
  assert.ok(startPrompt.includes("[Amadeus VM workspace: /repo]"));
  assert.ok(startPrompt.includes("Пользователь пишет с pc1"));
  assert.ok(startPrompt.includes("amadeus.request_mcp"));
  assert.ok(startPrompt.endsWith("\n\nпривет"));

  // Next step with identical context -> only the user message
  let ctxUpdated = false;
  const stepPrompt = formatPromptText({
    text: "дальше",
    threadId: "t1",
    session,
    workspaceEnv,
    showSteps: true,
    previousPromptContext: savedCtx,
    onPromptContext: () => {
      ctxUpdated = true;
    },
  });
  assert.equal(ctxUpdated, false);
  assert.equal(stepPrompt, "дальше");

  // Next step with changed workspace -> only workspace updated + message
  let savedCtx2 = null;
  const stepChanged = formatPromptText({
    text: "смотри сюда",
    threadId: "t1",
    session: { ...session, workspace: { mode: "pc" } },
    workspaceEnv: { ...workspaceEnv, workspaceHint: "[Amadeus PC workspace: pc1]" },
    showSteps: true,
    previousPromptContext: savedCtx,
    onPromptContext: (ctx) => {
      savedCtx2 = ctx;
    },
  });
  assert.ok(savedCtx2);
  assert.equal(stepChanged, "[Amadeus PC workspace: pc1]\n\nсмотри сюда");
});

test("prompt templates allow full freedom, explicit [сообщение], and prevent tag injection", () => {
  const session = { owner: OWNER_A, workspace: { mode: "none" }, autoTitle: true, readOnly: false };
  const workspaceEnv = {
    mcpAmadeus: { name: "amadeus" },
    workspaceHint: "[Amadeus VM workspace: /repo]",
    senderPc: "pc2",
    mcpCatalog: [["plugins", "desc", "Amadeus", false]],
    mounts: [],
  };

  // User drops [среда] and [мсп], keeps [шаги] and custom text + puts [сообщение] in the middle
  const custom = {
    start: "[шаги]\n[Мой тег не из списка]\n\nЗапрос:\n[сообщение]\n\nОтвечай коротко.",
    step: "[Отвечай одним абзацем]",
  };

  let savedCtx = null;
  const outStart = formatPromptText({
    text: "тест [шаги] внутри сообщения",
    threadId: "t2",
    session,
    workspaceEnv,
    showSteps: true,
    promptTemplates: custom,
    onPromptContext: (ctx) => {
      savedCtx = ctx;
    },
  });

  assert.ok(savedCtx, "context still recorded on turn 1 so turn 2 uses step");
  assert.ok(outStart.includes(STEPS_HINT));
  assert.ok(outStart.includes("[Мой тег не из списка]"));
  assert.ok(!outStart.includes("[Amadeus VM workspace: /repo]"), "omitted [среда] must not be sent");
  assert.ok(!outStart.includes("amadeus.request_mcp"), "omitted [мсп] must not be sent");
  assert.ok(outStart.includes("Запрос:\nтест [шаги] внутри сообщения\n\nОтвечай коротко."));

  const outStep = formatPromptText({
    text: "следующий вопрос",
    threadId: "t2",
    session,
    workspaceEnv: { ...workspaceEnv, workspaceHint: "[Changed workspace]" },
    promptTemplates: custom,
    previousPromptContext: savedCtx,
  });
  assert.equal(outStep, "[Отвечай одним абзацем]\n\nследующий вопрос");

  // Empty template sends only the message
  const emptyOut = renderPromptTemplate("", { среда: "[X]" }, { messageText: "только текст" });
  assert.equal(emptyOut, "только текст");

  // normalizePromptTemplates distinguishes empty string from default
  const normEmpty = normalizePromptTemplates({ start: "", step: DEFAULT_PROMPT_TEMPLATES.step });
  assert.equal(normEmpty.start, "");
  assert.equal(normEmpty.isCustom, true);
});

test("db stores prompt templates per owner and resets cleanly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-pt-db-"));
  const db = createAmadeusDb({ dbPath: path.join(dir, "amadeus.sqlite") });
  try {
    const defA = db.getPromptTemplates(OWNER_A);
    assert.equal(defA.isCustom, false);
    assert.equal(defA.start, DEFAULT_PROMPT_TEMPLATES.start);
    assert.equal(defA.step, DEFAULT_PROMPT_TEMPLATES.step);

    const savedA = db.setPromptTemplates(OWNER_A, { start: "[шаги]", step: "" });
    assert.equal(savedA.isCustom, true);
    assert.equal(savedA.start, "[шаги]");
    assert.equal(savedA.step, "");

    assert.equal(db.getPromptTemplates(OWNER_A).start, "[шаги]");
    assert.equal(db.getPromptTemplates(OWNER_A).step, "");
    // Owner B stays untouched
    assert.equal(db.getPromptTemplates(OWNER_B).isCustom, false);
    assert.equal(db.getPromptTemplates(OWNER_B).start, DEFAULT_PROMPT_TEMPLATES.start);

    // Resetting clears custom flag
    const resetA = db.setPromptTemplates(OWNER_A, null);
    assert.equal(resetA.isCustom, false);
    assert.equal(db.getPromptTemplates(OWNER_A).isCustom, false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP API GET/POST /app/api/prompt-templates and /preview work end-to-end", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-pt-srv-"));
  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(path.join(userBase, OWNER_A), { recursive: true });
  const dummyEngine = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [],
    getRateLimits: async () => ({ ok: true, providers: [] }),
    runTurn: async () => ({ status: "complete", text: "ok" }),
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    shutdown: () => {},
  };
  const srv = createChatApiServer({
    openclawConfig: {
      channels: { telegram: { accounts: { default: { botToken: "" } } } },
    },
    dbPath: path.join(tmpDir, "amadeus.db"),
    legacyArchiveDbPath: path.join(tmpDir, "legacy.db"),
    adminMetaPath: path.join(tmpDir, "admin-users.json"),
    adminTokensPath: path.join(tmpDir, "admin-tokens.json"),
    loginCodesPath: path.join(tmpDir, "login-codes.json"),
    accessRequestsPath: path.join(tmpDir, "access-requests.json"),
    selfChatPath: path.join(tmpDir, "self-chat.json"),
    projectsPath: path.join(tmpDir, "projects.json"),
    pluginsDir: path.join(tmpDir, "plugins"),
    artifactsPath: path.join(tmpDir, "artifacts.json"),
    internalKey: INTERNAL_KEY,
    vmOpts: { userBase },
    codexEngine: dummyEngine,
    agyEngine: { ...dummyEngine, name: "agy" },
    pilot: async () => ({ ok: true, devices: [], bindings: [] }),
    enableTelegramPoller: false,
  });

  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  const port = srv.server.address().port;
  try {
    const rGet = await apiCall(port, "GET", "/app/api/prompt-templates");
    assert.equal(rGet.status, 200);
    assert.equal(rGet.data.isCustom, false);
    assert.equal(rGet.data.start, DEFAULT_PROMPT_TEMPLATES.start);
    assert.equal(rGet.data.tags.length, PROMPT_TAGS.length);

    const rSave = await apiCall(port, "POST", "/app/api/prompt-templates", {
      body: { start: "Свой промпт\n[шаги]", step: "[среда]" },
    });
    assert.equal(rSave.status, 200);
    assert.equal(rSave.data.ok, true);
    assert.equal(rSave.data.isCustom, true);

    const rGet2 = await apiCall(port, "GET", "/app/api/prompt-templates");
    assert.equal(rGet2.data.start, "Свой промпт\n[шаги]");
    assert.equal(rGet2.data.step, "[среда]");

    const rPrevStart = await apiCall(port, "POST", "/app/api/prompt-templates/preview", {
      body: { slot: "start", template: "[шаги]\nСвой текст" },
    });
    assert.equal(rPrevStart.status, 200);
    assert.equal(rPrevStart.data.ok, true);
    assert.ok(rPrevStart.data.rendered.includes(STEPS_HINT));
    assert.ok(rPrevStart.data.rendered.includes("Свой текст"));

    const rPrevStepQuiet = await apiCall(port, "POST", "/app/api/prompt-templates/preview", {
      body: { slot: "step", template: "[среда]\n[файлы]", simulateChanges: false },
    });
    assert.equal(rPrevStepQuiet.status, 200);
    assert.equal(rPrevStepQuiet.data.rendered, "Привет, проверь пожалуйста задачу.");

    const rPrevStepChanged = await apiCall(port, "POST", "/app/api/prompt-templates/preview", {
      body: { slot: "step", template: "[среда]\n[файлы]", simulateChanges: true },
    });
    assert.equal(rPrevStepChanged.status, 200);
    assert.ok(rPrevStepChanged.data.rendered.includes("Рабочая среда Amadeus"));
    assert.ok(rPrevStepChanged.data.rendered.includes("screenshot.png"));

    const rReset = await apiCall(port, "POST", "/app/api/prompt-templates", {
      body: { reset: true },
    });
    assert.equal(rReset.status, 200);
    assert.equal(rReset.data.isCustom, false);
  } finally {
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildPromptTemplatesModal renders wide/narrow layouts, inserts tags, and previews", () => {
  const state = { cols: 100, rows: 32, modal: null };
  let drawCount = 0;
  const ctx = {
    state,
    api: async () => ({ ok: true, rendered: "preview text", hasLiveSession: false, engine: "codex" }),
    draw: () => {
      drawCount++;
    },
    showNotice: () => {},
    activeSession: () => null,
  };
  const modal = {
    kind: "prompt-templates",
    slot: "start",
    mode: "editor",
    loading: false,
    saving: false,
    simulateChanges: true,
    initial: { start: DEFAULT_PROMPT_TEMPLATES.start, step: DEFAULT_PROMPT_TEMPLATES.step },
    draft: { start: DEFAULT_PROMPT_TEMPLATES.start, step: DEFAULT_PROMPT_TEMPLATES.step },
    defaults: DEFAULT_PROMPT_TEMPLATES,
    tags: PROMPT_TAGS,
    error: "",
  };
  state.modal = modal;

  // Wide layout has both editor textarea and tags scroll
  const wide = buildPromptTemplatesModal(ctx, modal);
  assert.ok(wide.items.some((i) => i.id === "sp-editor" && i.type === "textarea"));
  assert.ok(wide.items.some((i) => i.id === "sp-tags-scroll" && i.type === "scroll"));

  // Click tag [сообщение] inserts it into draft.start
  const tagsScroll = wide.items.find((i) => i.id === "sp-tags-scroll");
  const msgBtn = tagsScroll.items.find((i) => i.type === "button" && i.text.includes("[сообщение]"));
  assert.ok(msgBtn);
  msgBtn.onActivate();
  assert.ok(modal.draft.start.includes("[сообщение]"));
  assert.ok(drawCount > 0);

  // Switch to preview mode
  modal.mode = "preview";
  const prevOverlay = buildPromptTemplatesModal(ctx, modal);
  assert.ok(prevOverlay.items.some((i) => i.id === "sp-preview-scroll"));

  // Narrow layout exposes dedicated [теги] tab
  state.cols = 52;
  modal.mode = "tags";
  const narrow = buildPromptTemplatesModal(ctx, modal);
  assert.ok(narrow.items.some((i) => i.id === "sp-mode-tags"));
  assert.ok(narrow.items.some((i) => i.id === "sp-tags-scroll"));
});

test("prompt templates preserve user edits across default updates and track per-slot base hashes", () => {
  const oldDefaults = { start: "стандарт v1\n[среда]", step: "шаг v1\n[среда]" };
  const newDefaults = { start: "стандарт v2\n[среда]", step: "шаг v2\n[среда]" };
  const oldStartHash = hashPromptTemplate(oldDefaults.start);
  const newStartHash = hashPromptTemplate(newDefaults.start);
  assert.notEqual(oldStartHash, newStartHash);

  // User customized only start on v1; step was omitted so it follows v2 automatically
  const stored = { start: "мой промпт\n[среда]", startBaseHash: oldStartHash };
  const onV1 = normalizePromptTemplates(stored, { defaults: oldDefaults });
  assert.equal(onV1.start, "мой промпт\n[среда]");
  assert.equal(onV1.step, oldDefaults.step);
  assert.equal(onV1.isCustom, true);
  assert.deepEqual(onV1.customSlots, { start: true, step: false });
  assert.deepEqual(onV1.defaultUpdated, { start: false, step: false });
  assert.equal(onV1.hasDefaultUpdate, false);

  // When defaults update to v2, user's custom start stays intact and is flagged as having a default update,
  // while untouched step automatically picks up v2 without being marked outdated.
  const onV2 = normalizePromptTemplates(stored, { defaults: newDefaults });
  assert.equal(onV2.start, "мой промпт\n[среда]");
  assert.equal(onV2.step, newDefaults.step);
  assert.deepEqual(onV2.customSlots, { start: true, step: false });
  assert.deepEqual(onV2.defaultUpdated, { start: true, step: false });
  assert.equal(onV2.hasDefaultUpdate, true);
});

test("db migrates legacy prompt_templates_json, persists per-slot base hashes, and keeps outdated flag until reset", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-pt-mig-"));
  const dbPath = path.join(dir, "amadeus.sqlite");
  let db = createAmadeusDb({ dbPath });
  db.close();

  // Seed legacy and outdated rows directly into SQLite
  const rawDb = new DatabaseSync(dbPath);
  try {
    rawDb
      .prepare("INSERT INTO user_prefs (owner, help_seen_id, prompt_templates_json, updated_at) VALUES (?, 0, ?, ?)")
      .run(
        OWNER_A,
        JSON.stringify({ start: "старый свой старт", step: DEFAULT_PROMPT_TEMPLATES.step }),
        Date.now()
      );
    rawDb
      .prepare("INSERT INTO user_prefs (owner, help_seen_id, prompt_templates_json, updated_at) VALUES (?, 0, ?, ?)")
      .run(
        OWNER_B,
        JSON.stringify({ start: "свой старт с v1", startBaseHash: "0000000000000001" }),
        Date.now()
      );
  } finally {
    rawDb.close();
  }

  // Reopen DB to run startup migration
  db = createAmadeusDb({ dbPath });
  try {
    const inspectDb = new DatabaseSync(dbPath);
    let rawA;
    try {
      rawA = JSON.parse(
        inspectDb.prepare("SELECT prompt_templates_json FROM user_prefs WHERE owner = ?").get(OWNER_A)
          .prompt_templates_json
      );
    } finally {
      inspectDb.close();
    }
    assert.equal(rawA.start, "старый свой старт");
    assert.equal(rawA.startBaseHash, DEFAULT_PROMPT_HASHES.start);
    assert.equal(rawA.step, undefined, "unchanged default step must be dropped during migration");

    const curB = db.getPromptTemplates(OWNER_B);
    assert.equal(curB.start, "свой старт с v1");
    assert.equal(curB.defaultUpdated.start, true);
    assert.equal(curB.defaultUpdated.step, false);
    assert.equal(curB.hasDefaultUpdate, true);

    // Editing custom start without resetting preserves old startBaseHash
    const tweakedB = db.setPromptTemplates(OWNER_B, {
      start: "свой старт с v1 + правка",
      step: DEFAULT_PROMPT_TEMPLATES.step,
    });
    assert.equal(tweakedB.start, "свой старт с v1 + правка");
    assert.equal(tweakedB.baseHashes.start, "0000000000000001");
    assert.equal(tweakedB.defaultUpdated.start, true);

    // Resetting and saving on top of current default clears outdated flag
    const updatedB = db.setPromptTemplates(OWNER_B, {
      start: `${DEFAULT_PROMPT_TEMPLATES.start}\nОтвечай коротко.`,
      step: DEFAULT_PROMPT_TEMPLATES.step,
      baseHashes: { start: DEFAULT_PROMPT_HASHES.start, step: DEFAULT_PROMPT_HASHES.step },
    });
    assert.equal(updatedB.isCustom, true);
    assert.equal(updatedB.baseHashes.start, DEFAULT_PROMPT_HASHES.start);
    assert.equal(updatedB.defaultUpdated.start, false);
    assert.equal(updatedB.hasDefaultUpdate, false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("buildPromptTemplatesModal turns [сбросить] into [сбросить и обновить] on default update and avoids overlap", () => {
  const state = { cols: 100, rows: 32, modal: null };
  const ctx = {
    state,
    api: async () => ({ ok: true }),
    draw: () => {},
    showNotice: () => {},
    activeSession: () => null,
  };
  const modal = {
    kind: "prompt-templates",
    slot: "start",
    mode: "editor",
    loading: false,
    saving: false,
    simulateChanges: true,
    initial: { start: "свой старт v1", step: DEFAULT_PROMPT_TEMPLATES.step },
    draft: { start: "свой старт v1", step: DEFAULT_PROMPT_TEMPLATES.step },
    defaults: DEFAULT_PROMPT_TEMPLATES,
    defaultHashes: DEFAULT_PROMPT_HASHES,
    initialBaseHashes: { start: "0000000000000001", step: DEFAULT_PROMPT_HASHES.step },
    baseHashes: { start: "0000000000000001", step: DEFAULT_PROMPT_HASHES.step },
    tags: PROMPT_TAGS,
    error: "",
  };
  state.modal = modal;

  // Wide layout: button becomes [сбросить и обновить] with success intent, status notes update
  const wide = buildPromptTemplatesModal(ctx, modal);
  const resetBtn = wide.items.find((i) => i.id === "sp-reset");
  const statusLine = wide.items.find((i) => i.id === "sp-status");
  assert.equal(resetBtn.text, "[сбросить и обновить]");
  assert.equal(resetBtn.intent, "success");
  assert.equal(resetBtn.disabled, false);
  assert.ok(statusLine.text.includes("стандарт обновлён"));

  // Narrow layout: [сбросить и обновить] degrades gracefully without overlapping [отмена]
  state.cols = 42;
  const narrow = buildPromptTemplatesModal(ctx, modal);
  const nReset = narrow.items.find((i) => i.id === "sp-reset");
  const nCancel = narrow.items.find((i) => i.id === "sp-cancel");
  assert.ok(nReset.x + nReset.text.length < nCancel.x, "reset button must not overlap cancel button");

  // Activating [сбросить и обновить] resets draft to new default and updates baseHash
  state.cols = 100;
  resetBtn.onActivate();
  assert.equal(modal.draft.start, DEFAULT_PROMPT_TEMPLATES.start);
  assert.equal(modal.baseHashes.start, DEFAULT_PROMPT_HASHES.start);

  // Subsequent edit on top of the updated default shows regular [сбросить]
  modal.draft.start = `${DEFAULT_PROMPT_TEMPLATES.start}\nМоя добавка`;
  const afterEdit = buildPromptTemplatesModal(ctx, modal);
  const resetAfter = afterEdit.items.find((i) => i.id === "sp-reset");
  assert.equal(resetAfter.text, "[сбросить]");
  assert.equal(resetAfter.intent, undefined);
  assert.equal(resetAfter.disabled, false);

  // Reverting draft back to initial custom text restores [сбросить и обновить]
  modal.draft.start = modal.initial.start;
  const reverted = buildPromptTemplatesModal(ctx, modal);
  assert.equal(reverted.items.find((i) => i.id === "sp-reset").text, "[сбросить и обновить]");
});
