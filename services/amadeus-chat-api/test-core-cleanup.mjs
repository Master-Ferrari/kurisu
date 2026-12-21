import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { resolveDefaultUserBase } from "./sandbox.mjs";
import { createMediaStore, resolveDefaultStateDir } from "./media-store.mjs";
import { getVmRootsForOwner, createVmDirectory, listVmDirectories } from "./vm-browser.mjs";
import { createDraftAttachmentHelper } from "./draft-attachments.mjs";
import { createProjectsStore } from "./projects.mjs";
import { createLegacyArchiveReader } from "./legacy-reader.mjs";
import { createChatApiServer } from "./server.mjs";

const OWNER = "364441410";
const INTERNAL_KEY = "k".repeat(48);

function makeTmp(prefix = "amadeus-core-cleanup-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startServer(srv) {
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  return `http://127.0.0.1:${port}`;
}

test("resolveDefaultUserBase and resolveDefaultStateDir honor Amadeus env and Core defaults", () => {
  assert.equal(resolveDefaultUserBase({ AMADEUS_VM_USER_BASE: "/custom/users", AMADEUS_CORE_ONLY: "1" }), "/custom/users");
  assert.equal(resolveDefaultUserBase({ AMADEUS_CORE_ONLY: "1" }), "/data/users");

  assert.equal(
    resolveDefaultStateDir({ AMADEUS_STATE_DIR: "/data/media", OPENCLAW_STATE_DIR: "/legacy/oc", AMADEUS_CORE_ONLY: "1" }),
    "/data/media"
  );
  assert.equal(resolveDefaultStateDir({ OPENCLAW_STATE_DIR: "/legacy/oc" }), "/legacy/oc");
  assert.equal(resolveDefaultStateDir({ AMADEUS_CORE_ONLY: "1" }), "/data/media");
});

test("vm-browser and draft-attachments honor AMADEUS_VM_USER_BASE without explicit userBase", async (t) => {
  const tmp = makeTmp();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const usersDir = path.join(tmp, "users");
  const prev = process.env.AMADEUS_VM_USER_BASE;
  process.env.AMADEUS_VM_USER_BASE = usersDir;
  t.after(() => {
    if (prev === undefined) delete process.env.AMADEUS_VM_USER_BASE;
    else process.env.AMADEUS_VM_USER_BASE = prev;
  });

  const roots = getVmRootsForOwner(OWNER);
  assert.equal(roots[0].rootPath, path.join(usersDir, OWNER));
  assert.equal(roots[0].label, `users/${OWNER}`);

  const created = await createVmDirectory(OWNER, "personal", ".", "demo-proj");
  assert.equal(created.absPath, fs.realpathSync(path.join(usersDir, OWNER, "demo-proj")));
  const listed = await listVmDirectories(OWNER);
  assert.ok(listed.dirs.some((d) => d.name === "demo-proj"));

  const notePath = path.join(usersDir, OWNER, "demo-proj", "note.txt");
  fs.writeFileSync(notePath, "hello");
  const mediaStore = createMediaStore({ stateDir: path.join(tmp, "media"), userBase: usersDir });
  const helper = createDraftAttachmentHelper({
    owner: OWNER,
    mediaStore,
    resolveFile: (p) => mediaStore.registerFile(OWNER, "main", p),
  });
  const resolved = helper.resolveList([{ relPath: "demo-proj/note.txt", name: "note.txt", mime: "text/plain" }]);
  assert.equal(resolved.stored.length, 1);
  assert.equal(resolved.stored[0].relPath, "demo-proj/note.txt");
  assert.equal(resolved.stored[0].absPath, fs.realpathSync(notePath));
});

test("server propagates AMADEUS_VM_USER_BASE and normalizes legacy 'openclaw' engine to 'codex'", async (t) => {
  const tmp = makeTmp();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const usersDir = path.join(tmp, "users");
  const stateDir = path.join(tmp, "media");
  fs.mkdirSync(path.join(usersDir, OWNER), { recursive: true });
  fs.mkdirSync(path.join(stateDir, "media"), { recursive: true });
  fs.writeFileSync(path.join(usersDir, OWNER, "memo.txt"), "self-chat file");

  const projectsPath = path.join(tmp, "projects.json");
  fs.writeFileSync(
    projectsPath,
    JSON.stringify({
      version: 1,
      projects: [
        {
          id: "p_legacy",
          owner: OWNER,
          name: "Legacy",
          defaults: { engine: "openclaw", model: "openai/gpt-6.3-astra" },
        },
      ],
      ungroupedDefaults: { [OWNER]: { engine: "openclaw" } },
    })
  );

  // Verify projectsStore normalizes legacy "openclaw" on load
  const storeCheck = createProjectsStore({ filePath: projectsPath });
  assert.equal(storeCheck.getForOwner("p_legacy", OWNER)?.defaults?.engine, "codex");
  assert.equal(storeCheck.getUngroupedDefaults(OWNER)?.engine, "codex");

  const prevUserBase = process.env.AMADEUS_VM_USER_BASE;
  const prevStateDir = process.env.AMADEUS_STATE_DIR;
  process.env.AMADEUS_VM_USER_BASE = usersDir;
  process.env.AMADEUS_STATE_DIR = stateDir;
  t.after(() => {
    if (prevUserBase === undefined) delete process.env.AMADEUS_VM_USER_BASE;
    else process.env.AMADEUS_VM_USER_BASE = prevUserBase;
    if (prevStateDir === undefined) delete process.env.AMADEUS_STATE_DIR;
    else process.env.AMADEUS_STATE_DIR = prevStateDir;
  });

  const dummyEngine = {
    isAvailable: () => true,
    listModels: async () => [{ id: "openai/gpt-6.3-astra", shortId: "gpt-6.3-astra", isDefault: true }],
    shutdownAll: () => {},
  };

  // Deliberately omit vmOpts and stateDir to verify env-driven Core startup
  const app = createChatApiServer({
    internalKey: INTERNAL_KEY,
    initialAcl: { allowed: [OWNER], rights: { [OWNER]: { admin: true, exec: true } } },
    dbPath: path.join(tmp, "amadeus.db"),
    adminMetaPath: path.join(tmp, "admin-users.json"),
    selfChatPath: path.join(tmp, "self-chat.json"),
    projectsPath,
    artifactsPath: path.join(tmp, "artifacts.json"),
    codexEngine: dummyEngine,
    agyEngine: dummyEngine,
    enableTelegramPoller: false,
  });
  const baseUrl = await startServer(app.server);
  t.after(() => new Promise((r) => app.server.close(r)));

  const headers = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    "x-amadeus-owner": OWNER,
    "content-type": "application/json",
  };

  // 1. VM browser uses AMADEUS_VM_USER_BASE (/users/<owner>), not ~/.openclaw/user-repos
  const dirRes = await fetch(`${baseUrl}/app/api/vm/dirs`, { headers });
  assert.equal(dirRes.status, 200);
  const dirJson = await dirRes.json();
  assert.equal(dirJson.currentAbs, fs.realpathSync(path.join(usersDir, OWNER)));

  // 2. Self-chat attachment resolves relative path against AMADEUS_VM_USER_BASE
  const selfRes = await fetch(`${baseUrl}/app/api/sessions/send`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      sessionKey: `self:${OWNER}`,
      message: "check attachment",
      attachments: [{ relPath: "memo.txt", name: "memo.txt", mime: "text/plain" }],
    }),
  });
  assert.equal(selfRes.status, 200);
  const selfJson = await selfRes.json();
  assert.equal(selfJson.ok, true);
  assert.equal(selfJson.message?.files?.length, 1);
  assert.equal(selfJson.message.files[0].name, "memo.txt");

  // 3. Creating session with legacy engine:"openclaw" returns engine:"codex" & source:"codex"
  const sessRes = await fetch(`${baseUrl}/app/api/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({ title: "compat", engine: "openclaw" }),
  });
  assert.equal(sessRes.status, 200);
  const sessJson = await sessRes.json();
  assert.equal(sessJson.session?.engine, "codex");
  assert.equal(sessJson.session?.source, "codex");

  // 4. Updating project defaults normalizes "openclaw" -> "codex"
  const projRes = await fetch(`${baseUrl}/app/api/projects/patch`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: "p_legacy", defaults: { engine: "openclaw" } }),
  });
  assert.equal(projRes.status, 200);
  const projJson = await projRes.json();
  assert.equal(projJson.project?.defaults?.engine, "codex");

  // 5. /internal/active-runs reports codexRuns instead of openclawRuns
  const runsRes = await fetch(`${baseUrl}/internal/active-runs`, {
    headers: { "x-amadeus-internal-key": INTERNAL_KEY },
  });
  assert.equal(runsRes.status, 200);
  const runsJson = await runsRes.json();
  assert.ok(Array.isArray(runsJson.codexRuns));
  assert.equal("openclawRuns" in runsJson, false);
});

test("legacy-reader reads archived 'openclaw' rows and exposes source:'codex'", (t) => {
  const tmp = makeTmp();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const archiveDbPath = path.join(tmp, "amadeus-legacy-archive.db");
  const db = new DatabaseSync(archiveDbPath);
  db.exec(`
    CREATE TABLE legacy_sessions (
      session_key TEXT PRIMARY KEY, owner TEXT, source TEXT, title TEXT,
      model TEXT, thinking_level TEXT, project_id TEXT, raw_meta_json TEXT,
      created_at INTEGER, updated_at INTEGER
    );
    CREATE TABLE legacy_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT, entry_id TEXT,
      role TEXT, text TEXT, raw_event_json TEXT, created_at INTEGER
    );
  `);
  db.prepare(
    `INSERT INTO legacy_sessions (session_key, owner, source, title, created_at, updated_at)
     VALUES ('agent:main:web:legacy1', ?, 'openclaw', 'Old Chat', 1000, 2000)`
  ).run(OWNER);
  db.prepare(
    `INSERT INTO legacy_messages (session_key, entry_id, role, text, raw_event_json, created_at)
     VALUES ('agent:main:web:legacy1', 'e1', 'user', 'hello legacy', '{}', 1500)`
  ).run();
  db.close();

  const reader = createLegacyArchiveReader({ archiveDbPath });
  t.after(() => reader.close());
  const list = reader.listSessionsForOwner(OWNER);
  assert.equal(list.length, 1);
  assert.equal(list[0].engine, "codex");
  assert.equal(list[0].source, "codex");
});

test("amadeus-core Dockerfile and dockerignore contain no OpenClaw env or pilot-files", () => {
  const dockerfile = fs.readFileSync(new URL("../amadeus-core/Dockerfile", import.meta.url), "utf8");
  const dockerignore = fs.readFileSync(new URL("../amadeus-core/Dockerfile.dockerignore", import.meta.url), "utf8");
  assert.match(dockerfile, /\bAMADEUS_VM_USER_BASE=\/data\/users\b/);
  assert.match(dockerfile, /\bAMADEUS_STATE_DIR=\/data\/media\b/);
  assert.equal(/OPENCLAW/i.test(dockerfile), false);
  assert.match(dockerignore, /^kurisu-relay\/pilot-files$/m);
});
