import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createChatOrchestrator } from "./chat-orchestrator.mjs";
import { createAmadeusDb } from "./db.mjs";
import { createEventBus } from "./event-bus.mjs";
import {
  createMediaStore,
  extractMarkdownMediaRefs,
  stripResolvedMarkdownImages,
} from "./media-store.mjs";
import { createTelegramBridge } from "./telegram-bridge.mjs";
import { ensureOwnerWorkspaceDir, formatPromptText, resolveExecutionWorkspace, resolveSandboxHostPath } from "./sandbox.mjs";
import { handleStorageAndMediaRoutes } from "./routes/storage.mjs";
import { createChatApiServer } from "./server.mjs";
import { createPcWorkspaceProxy } from "./pc-workspace-proxy.mjs";
import net from "node:net";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
  "base64"
);

test("extractMarkdownMediaRefs extracts local images and media links while ignoring code blocks and source files", () => {
  const sample = [
    "Готово!",
    "![Иллюстрация гейши](/repo/moonflower-geisha.png)",
    "![Анимация](sandbox:/repo/uploads/telegram/858-typing.gif)",
    "[Скачать MP4](sandbox:/repo/uploads/telegram/858-typing.mp4)",
    "[Открыть PNG](/repo/moonflower-geisha.png)",
    "[План](/repo/plan.md)",
    "[Строки кода](/repo/app.js#L10-L20)",
    "[app.js](/repo/app.js)",
    "```md",
    "![Пример в коде](/repo/ignored.png)",
    "```",
    "Инлайн `![x](/repo/inline.png)` и [pdf](file:///repo/report.pdf).",
  ].join("\n");

  const refs = extractMarkdownMediaRefs(sample);
  assert.deepEqual(
    refs.map((r) => ({ isImage: r.isImage, path: r.path })),
    [
      { isImage: true, path: "/repo/moonflower-geisha.png" },
      { isImage: true, path: "/repo/uploads/telegram/858-typing.gif" },
      { isImage: false, path: "/repo/uploads/telegram/858-typing.mp4" },
      { isImage: false, path: "/repo/moonflower-geisha.png" },
      { isImage: false, path: "/repo/plan.md" },
      { isImage: false, path: "/repo/report.pdf" },
    ]
  );

  const stripped = stripResolvedMarkdownImages(
    sample,
    new Set(["/repo/moonflower-geisha.png", "/repo/uploads/telegram/858-typing.gif"])
  );
  assert.ok(!stripped.includes("![Иллюстрация гейши]"));
  assert.ok(!stripped.includes("![Анимация](sandbox:"));
  assert.ok(stripped.includes("![Пример в коде](/repo/ignored.png)"));
});

test("chatOrchestrator stages Codex generated_images, resolves /repo markdown links, deduplicates, and sends photo to Telegram", async () => {
  // Use /var/tmp when available so fakeCodexHome is NOT under /tmp (which mediaStore allows directly)
  const testParent = fs.existsSync("/var/tmp") ? "/var/tmp" : os.tmpdir();
  const tmp = fs.mkdtempSync(path.join(testParent, "amadeus-media-test-"));
  const prevCodexHome = process.env.CODEX_HOME;
  const fakeCodexHome = path.join(tmp, ".codex");
  process.env.CODEX_HOME = fakeCodexHome;

  const owner = "332387588";
  const userBase = path.join(tmp, "user-repos");
  const ownerRepo = path.join(userBase, owner);
  fs.mkdirSync(ownerRepo, { recursive: true });

  const ownThreadId = "01a24c84-812d-7b11-8c92-50b97e5a6c40";
  const otherThreadId = "99999999-812d-7b11-8c92-50b97e5a6c40";
  const codexImgDir = path.join(fakeCodexHome, "generated_images", ownThreadId);
  const otherImgDir = path.join(fakeCodexHome, "generated_images", otherThreadId);
  fs.mkdirSync(codexImgDir, { recursive: true });
  fs.mkdirSync(otherImgDir, { recursive: true });

  const generatedPng = path.join(codexImgDir, "geisha-gen.png");
  const copiedRepoPng = path.join(ownerRepo, "moonflower-geisha.png");
  const otherUserSecretPng = path.join(otherImgDir, "secret.png");
  const sourceCodeFile = path.join(ownerRepo, "app.js");
  fs.writeFileSync(generatedPng, PNG_1X1);
  fs.writeFileSync(copiedRepoPng, PNG_1X1);
  fs.writeFileSync(otherUserSecretPng, Buffer.concat([PNG_1X1, Buffer.from("other")]));
  fs.writeFileSync(sourceCodeFile, "console.log('hi');\n");

  const db = createAmadeusDb({ dbPath: path.join(tmp, "amadeus.db") });
  const eventBus = createEventBus();
  const mediaStore = createMediaStore({ openclawDir: path.join(tmp, ".openclaw"), userBase });
  const tgCalls = [];
  let nextTgMsgId = 100;
  const fakeFetch = async (url, init) => {
    const method = String(url).split("/").pop();
    const isForm = init?.body instanceof FormData;
    const payload = isForm ? { formFields: [...init.body.keys()] } : JSON.parse(String(init?.body || "{}"));
    tgCalls.push({ method, payload });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, result: { message_id: nextTgMsgId++ } }),
    };
  };
  const telegramBridge = createTelegramBridge({
    db,
    getBotToken: () => "123456:TESTTOKEN",
    mediaStore,
    fetchImpl: fakeFetch,
  });

  let nextTurnResult = null;
  const fakeCodex = {
    async runTurn({ onThreadReady }) {
      onThreadReady?.({ engineThreadId: ownThreadId, engineCwd: "/repo" });
      return nextTurnResult;
    },
    async abortTurn() { return true; },
    async answerQuestion() { return { ok: true }; },
    async listModels() { return []; },
  };

  const orchestrator = createChatOrchestrator({
    db,
    codexEngine: fakeCodex,
    agyEngine: fakeCodex,
    eventBus,
    telegramBridge,
    mediaStore,
    storageArtifacts: { recordLocalArtifact: () => Promise.resolve() },
    pcWorkspaceProxy: null,
    adminService: { isAdmin: () => false, hasAgyAccess: () => false },
    userBase,
  });

  try {
    const sess = db.createSession(owner, {
      engine: "codex",
      title: "рисунок",
      tgThreadId: 77,
      tgMirrorEnabled: true,
    });

    // 1. Codex imageGeneration savedPath in $CODEX_HOME/generated_images + same file copied to /repo
    //    Must stage once, deduplicate identical PNG, strip ![...](/repo/...), clean [Открыть PNG](/repo/...) in TG,
    //    and send exactly ONE sendPhoto to Telegram!
    nextTurnResult = {
      status: "complete",
      text: [
        "Прикрепляю сохранённую иллюстрацию прямо сюда.",
        "",
        "![Иллюстрация гейши](/repo/moonflower-geisha.png)",
        "",
        "[Открыть PNG](/repo/moonflower-geisha.png)",
        "Код тут: [app.js](/repo/app.js)",
      ].join("\n"),
      engineTurnId: "trn_1",
      tools: ["image_gen"],
      execs: [],
      diffs: [],
      generatedPaths: [generatedPng],
    };

    const started1 = orchestrator.startTurn({
      sessionKey: sess.key,
      owner,
      text: "нарисуй гейшу",
      origin: { source: "telegram" },
    });
    const msg1 = await started1.completionPromise;
    assert.equal(msg1.files.length, 1, "identical generated + copied PNG must deduplicate to 1 file");
    assert.equal(msg1.files[0].kind, "image");
    assert.equal(fs.readdirSync(path.join(ownerRepo, "generated")).length, 1, "generated image must be staged inside owner's generated/ dir");
    assert.ok(!msg1.text.includes("![Иллюстрация гейши]"), "markdown image embed must be stripped when attached");

    const photoCalls1 = tgCalls.filter((c) => c.method === "sendPhoto");
    assert.equal(photoCalls1.length, 1, "Telegram must receive 1 sendPhoto");
    const msgCalls1 = tgCalls.filter((c) => c.method === "sendMessage");
    assert.ok(msgCalls1.length >= 1);
    const tgText1 = msgCalls1[msgCalls1.length - 1].payload.text;
    assert.ok(!tgText1.includes("/repo/moonflower-geisha.png"), "Telegram text must not leak raw /repo path");
    assert.ok(!tgText1.includes("/repo/app.js"), "Telegram text must clean raw local link syntax");
    assert.ok(tgText1.includes("app.js"), "Inline link label should remain readable");

    // 2. Security: crafting MEDIA: pointing to ANOTHER thread's generated_images must be rejected!
    tgCalls.length = 0;
    nextTurnResult = {
      status: "complete",
      text: `Попытка утечки\nMEDIA: ${otherUserSecretPng}`,
      engineTurnId: "trn_2",
      tools: [],
      execs: [],
      diffs: [],
      generatedPaths: [],
    };
    const started2 = orchestrator.startTurn({
      sessionKey: sess.key,
      owner,
      text: "покажи чужой файл",
      origin: { source: "telegram" },
    });
    const msg2 = await started2.completionPromise;
    assert.equal(msg2.files?.length || 0, 0, "other thread generated_images must never be attached");
    assert.equal(tgCalls.filter((c) => c.method === "sendPhoto" || c.method === "sendDocument").length, 0);

    // 3. sandbox:/ GIF + MP4 + Markdown artifact -> sendAnimation, sendVideo, and sendDocument to Telegram!
    const tgDir = path.join(ownerRepo, "uploads", "telegram");
    fs.mkdirSync(tgDir, { recursive: true });
    fs.writeFileSync(path.join(tgDir, "858-typing.gif"), Buffer.from("GIF89a" + "0".repeat(32)));
    fs.writeFileSync(path.join(tgDir, "858-typing.mp4"), Buffer.from("\x00\x00\x00\x18ftypmp42" + "1".repeat(32)));
    fs.writeFileSync(path.join(ownerRepo, "plan.md"), "# План\n\nГотово.\n");

    tgCalls.length = 0;
    nextTurnResult = {
      status: "complete",
      text: [
        "Ролик готов!",
        "",
        "![Анимация печатающегося текста](sandbox:/repo/uploads/telegram/858-typing.gif)",
        "",
        "[Скачать MP4](sandbox:/repo/uploads/telegram/858-typing.mp4)",
        "[План](/repo/plan.md)",
      ].join("\n"),
      engineTurnId: "trn_3",
      tools: [],
      execs: [],
      diffs: [],
      generatedPaths: [],
    };
    const started3 = orchestrator.startTurn({
      sessionKey: sess.key,
      owner,
      text: "сделай видео и план",
      origin: { source: "telegram" },
    });
    const msg3 = await started3.completionPromise;
    assert.equal(msg3.files.length, 2, "GIF and MP4 must be attached as files");
    assert.equal(msg3.artifacts.length, 1, "plan.md must be attached as artifact");
    assert.ok(!msg3.text.includes("sandbox:/repo/uploads/telegram/858-typing.gif"));
    assert.equal(tgCalls.filter((c) => c.method === "sendAnimation").length, 1, "GIF must use sendAnimation");
    assert.equal(tgCalls.filter((c) => c.method === "sendVideo").length, 1, "MP4 must use sendVideo");
    assert.equal(tgCalls.filter((c) => c.method === "sendDocument").length, 1, "plan.md artifact must be sent as document");
    const tgText3 = tgCalls.find((c) => c.method === "sendMessage")?.payload?.text || "";
    assert.ok(!tgText3.includes("sandbox:/repo"), "Telegram text must not leak sandbox:/repo links");
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveExecutionWorkspace emits noproject hint for personal root VM and PC footnote only when PC is not attached", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-ws-hint-"));
  const owner = "332387588";
  const ownerRoot = ensureOwnerWorkspaceDir(owner, tmp);
  try {
    const tgEnv = resolveExecutionWorkspace({
      session: {
        key: "v3:codex:tg1",
        owner,
        workspace: { mode: "vm", rootId: "personal", relPath: ".", absPath: ownerRoot, name: "сервер Amadeus" },
        readOnly: false,
      },
      userBase: tmp,
    });
    assert.ok(fs.existsSync(path.join(ownerRoot, "noproject")), "noproject dir must be created");
    assert.match(tgEnv.workspaceHint, /noproject/);
    assert.match(tgEnv.workspaceHint, /В приложении Amadeus на пк я могу дать тебе доступ к моему пк\./);

    const noneEnv = resolveExecutionWorkspace({
      session: { key: "v3:codex:web1", owner, workspace: { mode: "none" }, readOnly: false },
      userBase: tmp,
    });
    assert.equal(noneEnv.workspaceHint, "");

    const fakeProxy = { mintToken: () => "tok" };
    const pcEnv = resolveExecutionWorkspace({
      session: {
        key: "v3:codex:pc1",
        owner,
        workspace: { mode: "pc", deviceLabel: "MyPC", name: "Proj" },
        readOnly: false,
      },
      userBase: tmp,
      pcWorkspaceProxy: fakeProxy,
      pcApiUrl: "http://127.0.0.1:24785/internal/pc-tools",
    });
    assert.doesNotMatch(pcEnv.workspaceHint, /могу дать тебе доступ к моему пк/);

    const firstPrompt = formatPromptText({
      text: "привет",
      threadId: "thr_1",
      session: { workspace: { mode: "none" }, readOnly: false },
      workspaceEnv: noneEnv,
      showSteps: true,
    });
    assert.match(firstPrompt, /В приложении Amadeus на пк я могу дать тебе доступ к моему пк\./);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("hydrateMessage re-registers persisted files and artifacts in fresh mediaStore after server restart", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-rehydrate-media-"));
  const owner = "332387588";
  const userBase = path.join(tmp, "user-repos");
  const ownerDir = path.join(userBase, owner);
  fs.mkdirSync(ownerDir, { recursive: true });
  const imgPath = path.join(ownerDir, "pic.png");
  const mdPath = path.join(ownerDir, "notes.md");
  fs.writeFileSync(imgPath, PNG_1X1);
  fs.writeFileSync(mdPath, "# Notes\n");

  const dbPath = path.join(tmp, "amadeus.db");
  const db1 = createAmadeusDb({ dbPath });
  const ms1 = createMediaStore({ openclawDir: path.join(tmp, ".openclaw"), userBase });
  try {
    const sess = db1.createSession(owner, { engine: "codex", title: "rehydrate" });
    const regImg = ms1.registerFile(owner, "main", imgPath);
    const regMd = ms1.registerFile(owner, "main", mdPath);
    db1.appendMessage({
      sessionKey: sess.key,
      owner,
      role: "user",
      text: "смотри картинку",
      files: [{ absPath: imgPath, ...regImg }],
      artifacts: [{ name: "notes.md", path: mdPath, url: regMd.url, downloadUrl: regMd.downloadUrl }],
    });
    db1.close();

    // Simulate server restart: brand-new empty mediaStore registry & fresh DB handle
    const db2 = createAmadeusDb({ dbPath });
    const ms2 = createMediaStore({ openclawDir: path.join(tmp, ".openclaw"), userBase });
    assert.equal(ms2.getForOwner(regImg.token, owner), null, "fresh mediaStore must start empty");

    const msgs = db2.listMessages(sess.key, {
      resolveFile: (absPath, opts) => ms2.registerFile(owner, "main", absPath, opts),
    });
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].files.length, 1);
    assert.equal(msgs[0].files[0].url, regImg.url);
    assert.ok(ms2.getForOwner(msgs[0].files[0].token, owner), "file token must be re-registered in fresh mediaStore");
    assert.ok(ms2.getForOwner(msgs[0].artifacts[0].token, owner), "artifact token must be re-registered in fresh mediaStore");
    db2.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("chunked storage uploads support binary and base64 fallback and reject incomplete 0-byte finishes", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-upload-test-"));
  const userBase = path.join(tmp, "user-repos");
  const owner = "187882872";
  const internalKey = "k".repeat(48);
  const { server, shutdown } = createChatApiServer({
    openclawConfig: {
      agents: { defaults: { model: { primary: "openai/gpt-6.2-astra" }, thinkingDefault: "medium" } },
      bindings: [{ type: "route", agentId: "main", match: { channel: "telegram", accountId: "default" } }],
      commands: { allowFrom: { telegram: [owner] } },
      channels: { telegram: { allowFrom: [owner], accounts: { default: { botToken: "123:TEST", allowFrom: [owner] } } } },
    },
    openclawDir: tmp,
    dbPath: path.join(tmp, "amadeus.db"),
    projectsPath: path.join(tmp, "projects.json"),
    accessRequestsPath: path.join(tmp, "access-requests.json"),
    internalKey,
    vmOpts: { userBase },
    pilot: async () => ({ devices: [], bindings: [] }),
    distRoot: tmp,
    enableTelegramPoller: false,
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const baseHeaders = {
    "x-amadeus-internal-key": internalKey,
    "x-amadeus-owner": owner,
  };
  const jsonPost = async (urlPath, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: "POST",
      headers: { ...baseHeaders, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };

  try {
    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);

    // 1. Raw binary chunk upload
    const initBin = await jsonPost("/app/api/storage/upload/init", {
      filename: "photo_binary.png",
      totalSize: payload.length,
      mime: "image/png",
    });
    assert.equal(initBin.status, 200);
    assert.equal(initBin.data.supportsBase64, true);

    const chunkBin = await fetch(
      `http://127.0.0.1:${port}/app/api/storage/upload/chunk?uploadId=${encodeURIComponent(initBin.data.uploadId)}`,
      {
        method: "POST",
        headers: { ...baseHeaders, "content-type": "application/octet-stream" },
        body: payload,
      }
    );
    assert.equal(chunkBin.status, 200);
    assert.equal((await chunkBin.json()).receivedBytes, payload.length);

    const finBin = await jsonPost("/app/api/storage/upload/finish", {
      uploadId: initBin.data.uploadId,
      recordArtifact: true,
    });
    assert.equal(finBin.status, 200);
    assert.equal(finBin.data.file.size, payload.length);
    assert.deepEqual(fs.readFileSync(finBin.data.file.absPath), payload);

    // 2. Empty binary body (simulating macOS WKURLSchemeHandler dropping Blob) -> fallback to base64 JSON chunks
    const initB64 = await jsonPost("/app/api/storage/upload/init", {
      filename: "photo_fallback.png",
      totalSize: payload.length,
      mime: "image/png",
    });
    assert.equal(initB64.status, 200);

    const emptyChunk = await fetch(
      `http://127.0.0.1:${port}/app/api/storage/upload/chunk?uploadId=${encodeURIComponent(initB64.data.uploadId)}`,
      {
        method: "POST",
        headers: { ...baseHeaders, "content-type": "application/octet-stream" },
        body: Buffer.alloc(0),
      }
    );
    assert.equal(emptyChunk.status, 200);
    assert.equal((await emptyChunk.json()).receivedBytes, 0);

    const part1 = payload.subarray(0, 6);
    const part2 = payload.subarray(6);
    for (const [part, expectedBytes] of [[part1, part1.length], [part2, payload.length]]) {
      const res = await fetch(
        `http://127.0.0.1:${port}/app/api/storage/upload/chunk?uploadId=${encodeURIComponent(initB64.data.uploadId)}&encoding=base64`,
        {
          method: "POST",
          headers: { ...baseHeaders, "content-type": "application/json" },
          body: JSON.stringify({ dataBase64: part.toString("base64") }),
        }
      );
      assert.equal(res.status, 200);
      assert.equal((await res.json()).receivedBytes, expectedBytes);
    }

    const finB64 = await jsonPost("/app/api/storage/upload/finish", {
      uploadId: initB64.data.uploadId,
      recordArtifact: true,
    });
    assert.equal(finB64.status, 200);
    assert.equal(finB64.data.file.size, payload.length);
    assert.deepEqual(fs.readFileSync(finB64.data.file.absPath), payload);

    // 3. Incomplete upload (0 bytes received for non-empty file) must fail on finish and clean up .part
    const initInc = await jsonPost("/app/api/storage/upload/init", {
      filename: "photo_broken.png",
      totalSize: payload.length,
      mime: "image/png",
    });
    assert.equal(initInc.status, 200);
    const finInc = await jsonPost("/app/api/storage/upload/finish", {
      uploadId: initInc.data.uploadId,
      recordArtifact: true,
    });
    assert.equal(finInc.status, 400);
    assert.match(finInc.data.error, /не полностью/);
    const uploadingDir = path.join(userBase, owner, ".uploading");
    assert.equal(fs.existsSync(path.join(uploadingDir, `${initInc.data.uploadId}.part`)), false);
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("POST /app/api/devices/unpair removes paired binding and invalidates /app/api/me cache", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-unpair-test-"));
  const userBase = path.join(tmp, "user-repos");
  const owner = "187882872";
  const internalKey = "k".repeat(48);
  let bindings = [
    { id: "bind-old-1", label: "MacBook-Air-Admin.local" },
    { id: "bind-new-2", label: "MacBook-Air-Admin.local" },
  ];
  const unpairCalls = [];
  const { server, shutdown } = createChatApiServer({
    openclawConfig: {
      agents: { defaults: { model: { primary: "openai/gpt-6.2-astra" }, thinkingDefault: "medium" } },
      bindings: [{ type: "route", agentId: "main", match: { channel: "telegram", accountId: "default" } }],
      commands: { allowFrom: { telegram: [owner] } },
      channels: { telegram: { allowFrom: [owner], accounts: { default: { botToken: "123:TEST", allowFrom: [owner] } } } },
    },
    openclawDir: tmp,
    dbPath: path.join(tmp, "amadeus.db"),
    projectsPath: path.join(tmp, "projects.json"),
    accessRequestsPath: path.join(tmp, "access-requests.json"),
    internalKey,
    vmOpts: { userBase },
    pilot: async (req) => {
      if (req.action === "bindings") return { bindings: [...bindings] };
      if (req.action === "devices") return { devices: [], consoleDevices: [] };
      if (req.action === "unpair") {
        unpairCalls.push(req);
        const before = bindings.length;
        bindings = bindings.filter((b) => b.id !== req.id);
        return bindings.length < before ? { ok: true } : { error: "unavailable" };
      }
      return { devices: [], bindings: [] };
    },
    distRoot: tmp,
    enableTelegramPoller: false,
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const headers = {
    "x-amadeus-internal-key": internalKey,
    "x-amadeus-owner": owner,
    "content-type": "application/json",
  };

  try {
    // Prime /app/api/me cache with 2 duplicate bindings
    const me1 = await (await fetch(`http://127.0.0.1:${port}/app/api/me`, { headers })).json();
    assert.equal(me1.pairedDevices.length, 2);

    // Invalid empty id -> 400
    const badRes = await fetch(`http://127.0.0.1:${port}/app/api/devices/unpair`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "   " }),
    });
    assert.equal(badRes.status, 400);

    // Unknown id -> 404
    const missRes = await fetch(`http://127.0.0.1:${port}/app/api/devices/unpair`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "nonexistent" }),
    });
    assert.equal(missRes.status, 404);

    // Valid unpair -> 200 and /app/api/me immediately sees only 1 binding (cache invalidated)
    const okRes = await fetch(`http://127.0.0.1:${port}/app/api/devices/unpair`, {
      method: "POST",
      headers,
      body: JSON.stringify({ id: "bind-old-1" }),
    });
    assert.equal(okRes.status, 200);
    assert.equal((await okRes.json()).ok, true);
    assert.deepEqual(unpairCalls.at(-1), { action: "unpair", user: owner, id: "bind-old-1" });

    const me2 = await (await fetch(`http://127.0.0.1:${port}/app/api/me`, { headers })).json();
    assert.deepEqual(me2.pairedDevices, [{ id: "bind-new-2", label: "MacBook-Air-Admin.local" }]);
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("pcWorkspaceProxy isolates simultaneous multi-share folders on one PC and routes exec per share", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-multishare-test-"));
  const owner = "187882872";
  const devId = "11111111-2222-3333-4444-555555555555";
  const bindId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const devDir = path.join(tmp, devId);
  const shareA = path.join(devDir, "project", "s_111111111111");
  const shareB = path.join(devDir, "project", "s_222222222222");
  fs.mkdirSync(shareA, { recursive: true });
  fs.mkdirSync(shareB, { recursive: true });
  fs.writeFileSync(path.join(shareA, "id.txt"), "alpha-folder\n");
  fs.writeFileSync(path.join(shareB, "id.txt"), "beta-folder\n");

  const execPayloads = [];
  const sockPath = path.join(devDir, "powershell.sock");
  const sockServer = net.createServer((conn) => {
    let raw = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      raw += chunk;
      const nl = raw.indexOf("\n");
      if (nl !== -1) {
        const msg = JSON.parse(raw.slice(0, nl));
        execPayloads.push(msg);
        conn.end(JSON.stringify({ exitCode: 0, stdout: `ran:${msg.share || "legacy"}:${msg.command}`, stderr: "" }) + "\n");
      }
    });
  });
  await new Promise((r) => sockServer.listen(sockPath, r));

  try {
    const proxy = createPcWorkspaceProxy({
      mountsRoot: tmp,
      pilot: async () => ({
        devices: [
          {
            id: devId,
            binding: bindId,
            label: "MacBook-Air-Admin.local",
            multiShare: true,
            shares: [
              { id: "s_111111111111", name: "alpha", localPath: "/Users/dev/alpha", write: true },
              { id: "s_222222222222", name: "beta", localPath: "/Users/dev/beta", write: true },
            ],
          },
        ],
      }),
    });

    const tokA = proxy.mintToken({
      owner,
      sessionKey: "chat-a",
      bindingId: bindId,
      deviceLabel: "MacBook-Air-Admin.local",
      localPath: "/Users/dev/alpha",
      shareId: "s_111111111111",
      name: "alpha",
    });
    const tokB = proxy.mintToken({
      owner,
      sessionKey: "chat-b",
      bindingId: bindId,
      deviceLabel: "MacBook-Air-Admin.local",
      localPath: "/Users/dev/beta",
      name: "beta",
    });
    const tokMissing = proxy.mintToken({
      owner,
      sessionKey: "chat-c",
      bindingId: bindId,
      deviceLabel: "MacBook-Air-Admin.local",
      localPath: "/Users/dev/unmounted",
      name: "unmounted",
    });

    const scopeA = proxy.verifyAuthHeader(`Bearer ${tokA}`);
    const scopeB = proxy.verifyAuthHeader(`Bearer ${tokB}`);
    const scopeMissing = proxy.verifyAuthHeader(`Bearer ${tokMissing}`);

    // Both chats read their own isolated folder simultaneously on the SAME PC
    const readA = await proxy.executeTool(scopeA, "read", { path: "id.txt" });
    const readB = await proxy.executeTool(scopeB, "read", { path: "id.txt" });
    assert.equal(readA.ok, true);
    assert.equal(readA.content.trim(), "alpha-folder");
    assert.equal(readB.ok, true);
    assert.equal(readB.content.trim(), "beta-folder");

    // Exec sends the exact share ID for each chat
    const execA = await proxy.executeTool(scopeA, "exec", { command: "pwd" });
    const execB = await proxy.executeTool(scopeB, "exec", { command: "ls" });
    assert.equal(execA.ok, true);
    assert.equal(execA.stdout, "ran:s_111111111111:pwd");
    assert.equal(execB.ok, true);
    assert.equal(execB.stdout, "ran:s_222222222222:ls");
    assert.deepEqual(execPayloads, [
      { command: "pwd", share: "s_111111111111" },
      { command: "ls", share: "s_222222222222" },
    ]);

    // Unmounted folder must fail explicitly rather than leaking another folder
    const readMiss = await proxy.executeTool(scopeMissing, "read", { path: "id.txt" });
    assert.equal(readMiss.ok, false);
    assert.match(readMiss.error, /не подключена/);

    // Connected workspace list exposes both shares separately
    const wsList = await proxy.listConnectedWorkspaces(owner, { forceRefresh: true });
    assert.deepEqual(
      wsList.map((w) => ({ shareId: w.shareId, folderName: w.folderName })),
      [
        { shareId: "s_111111111111", folderName: "alpha" },
        { shareId: "s_222222222222", folderName: "beta" },
      ]
    );
  } finally {
    await new Promise((r) => sockServer.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("resolveSandboxHostPath and /app/api/artifact-text resolve /repo and /files links safely", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-sandbox-link-"));
  try {
    const openclawDir = path.join(tmp, ".openclaw");
    const userBase = path.join(openclawDir, "user-repos");
    const owner = "332387588";
    const otherOwner = "999999999";
    const ownerRoot = ensureOwnerWorkspaceDir(owner, userBase);
    const otherRoot = ensureOwnerWorkspaceDir(otherOwner, userBase);
    const adminExtDir = path.join(openclawDir, "workspace-admin", "ext-proj");
    fs.mkdirSync(path.join(ownerRoot, "docs"), { recursive: true });
    fs.mkdirSync(adminExtDir, { recursive: true });

    const hudPath = path.join(ownerRoot, "HUD.md");
    const nestedPath = path.join(ownerRoot, "docs", "ui.md");
    const binPath = path.join(ownerRoot, "bin.dat");
    const extPath = path.join(adminExtDir, "ext.md");
    const secretPath = path.join(otherRoot, "secret.md");
    fs.writeFileSync(hudPath, "# HUD\n\nPlay Bold 16px.\n");
    fs.writeFileSync(nestedPath, "# UI\n");
    fs.writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(extPath, "# External Admin Doc\n");
    fs.writeFileSync(secretPath, "top secret\n");

    const escapeLink = path.join(ownerRoot, "escape.md");
    try {
      fs.symlinkSync(secretPath, escapeLink);
    } catch {}

    // Direct unit checks for resolveSandboxHostPath
    assert.equal(resolveSandboxHostPath({ owner, rawPath: "/repo/HUD.md", userBase }), fs.realpathSync(hudPath));
    assert.equal(resolveSandboxHostPath({ owner, rawPath: "/repo/docs/ui.md", userBase }), fs.realpathSync(nestedPath));
    assert.equal(resolveSandboxHostPath({ owner, rawPath: "/files/HUD.md", userBase }), fs.realpathSync(hudPath));
    assert.equal(resolveSandboxHostPath({ owner, rawPath: "/repo/../999999999/secret.md", userBase }), null);
    if (fs.existsSync(escapeLink)) {
      assert.equal(resolveSandboxHostPath({ owner, rawPath: "/repo/escape.md", userBase }), null);
    }
    assert.equal(resolveSandboxHostPath({ owner, rawPath: "/tmp/other.md", userBase }), "/tmp/other.md");

    // Admin external VM mount: /repo -> extDir, /files -> ownerRoot, fallback /repo/HUD.md -> ownerRoot
    const extWs = { mode: "vm", absPath: adminExtDir, relPath: "." };
    assert.equal(
      resolveSandboxHostPath({ owner, rawPath: "/repo/ext.md", sessionWorkspace: extWs, userBase, isAdmin: true }),
      fs.realpathSync(extPath)
    );
    assert.equal(
      resolveSandboxHostPath({ owner, rawPath: "/files/HUD.md", sessionWorkspace: extWs, userBase, isAdmin: true }),
      fs.realpathSync(hudPath)
    );
    assert.equal(
      resolveSandboxHostPath({ owner, rawPath: "/repo/HUD.md", sessionWorkspace: extWs, userBase, isAdmin: true }),
      fs.realpathSync(hudPath)
    );
    // Non-admin must NOT resolve external VM mount even if workspace spec mentions it
    assert.equal(
      resolveSandboxHostPath({ owner, rawPath: "/repo/ext.md", sessionWorkspace: extWs, userBase, isAdmin: false }),
      null
    );

    // Route-level test for GET /app/api/artifact-text
    const mediaStore = createMediaStore({ openclawDir, userBase });
    const fakeDb = {
      getSession: (key) => (key === "sess_ext" ? { workspace: extWs } : { workspace: { mode: "pc" } }),
    };
    const callArtifactText = async (query, { asAdmin = false } = {}) => {
      let status = 0;
      let body = "";
      const res = {
        writeHead(code) {
          status = code;
        },
        end(chunk = "") {
          body += String(chunk);
        },
      };
      const urlObj = new URL(`http://127.0.0.1/app/api/artifact-text?${query}`);
      const handled = await handleStorageAndMediaRoutes({
        req: { method: "GET", headers: {} },
        res,
        pathname: "/app/api/artifact-text",
        urlObj,
        owner,
        agentId: asAdmin ? "admin" : "main",
        adminService: { isAdmin: () => asAdmin },
        vmOpts: { userBase },
        db: fakeDb,
        storageArtifacts: {},
        mediaStore,
        pcProxy: null,
      });
      assert.equal(handled, true);
      return { status, data: JSON.parse(body) };
    };

    const r1 = await callArtifactText("path=%2Frepo%2FHUD.md&sessionKey=sess_pc");
    assert.equal(r1.status, 200);
    assert.equal(r1.data.source, "cloud");
    assert.equal(r1.data.name, "HUD.md");
    assert.match(r1.data.content, /Play Bold 16px/);
    assert.equal(r1.data.localPath, undefined);

    const rBin = await callArtifactText("path=%2Frepo%2Fbin.dat&sessionKey=sess_pc");
    assert.equal(rBin.status, 415);

    const rTrav = await callArtifactText("path=%2Frepo%2F..%2F999999999%2Fsecret.md");
    assert.equal(rTrav.status, 404);

    const rExtAdmin = await callArtifactText("path=%2Frepo%2Fext.md&key=sess_ext", { asAdmin: true });
    assert.equal(rExtAdmin.status, 200);
    assert.match(rExtAdmin.data.content, /External Admin Doc/);

    const rExtUser = await callArtifactText("path=%2Frepo%2Fext.md&key=sess_ext", { asAdmin: false });
    assert.equal(rExtUser.status, 404);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
