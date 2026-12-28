import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { test } from "node:test";

import { createProjectsStore } from "./projects.mjs";
import { handleProjectRoutes } from "./routes/projects.mjs";
import { handleSessionRoutes } from "./routes/sessions.mjs";
import {
  LEGACY_COLLAPSED_PROJECTS_KEY,
  collapsedMapToIds,
  collapsedProjectsPrefKey,
  loadCollapsedProjectsFromStorage,
  normalizeCollapsedMap,
  reconcileServerCollapsedProjects,
  saveCollapsedProjectsToStorage,
} from "./public/modules/collapsed-projects.js";

function makeMemoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem(key) {
      return data.has(key) ? data.get(key) : null;
    },
    setItem(key, value) {
      data.set(key, String(value));
    },
    removeItem(key) {
      data.delete(key);
    },
  };
}

test("projects store: collapsedProjects persistence, explicit empty state, normalization, deletion and isolation", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-collapsed-store-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const filePath = path.join(tmpDir, "projects.json");

  const ownerA = "100001";
  const ownerB = "200002";

  const store1 = createProjectsStore({ filePath });
  const projA1 = store1.create(ownerA, { name: "Alpha" });
  const projA2 = store1.create(ownerA, { name: "Beta" });
  const projB1 = store1.create(ownerB, { name: "Gamma" });

  // Before first save -> null (distinct from explicit empty [])
  assert.equal(store1.getCollapsedProjects(ownerA), null);
  assert.equal(store1.getCollapsedProjects(ownerB), null);
  assert.equal(store1.getCollapsedProjects("invalid-owner"), null);

  // Validation errors
  assert.throws(
    () => store1.setCollapsedProjects("invalid-owner", []),
    (err) => err?.status === 400
  );
  assert.throws(
    () => store1.setCollapsedProjects(ownerA, { [projA1.id]: true }),
    (err) => err?.status === 400
  );

  // Normalization: keeps own valid projects + __ungrouped__, deduplicates, strips unknown & other owner's ids
  const savedA = store1.setCollapsedProjects(ownerA, [
    `  ${projA1.id}  `,
    "__ungrouped__",
    projA1.id,
    projB1.id,
    "prj_nonexistent",
    "",
    null,
    123,
  ]);
  assert.deepEqual(savedA, [projA1.id, "__ungrouped__"]);
  assert.deepEqual(store1.getCollapsedProjects(ownerA), [projA1.id, "__ungrouped__"]);
  assert.equal(store1.getCollapsedProjects(ownerB), null);

  // Explicit empty array saved for ownerB
  const savedB = store1.setCollapsedProjects(ownerB, []);
  assert.deepEqual(savedB, []);
  assert.deepEqual(store1.getCollapsedProjects(ownerB), []);

  // Reload from disk into a fresh store instance
  const store2 = createProjectsStore({ filePath });
  assert.deepEqual(store2.getCollapsedProjects(ownerA), [projA1.id, "__ungrouped__"]);
  assert.deepEqual(store2.getCollapsedProjects(ownerB), []);
  assert.equal(store2.getCollapsedProjects("300003"), null);

  // Removing a collapsed project filters it out without deleting owner's explicit key
  store2.setCollapsedProjects(ownerA, [projA2.id]);
  assert.deepEqual(store2.getCollapsedProjects(ownerA), [projA2.id]);
  const removed = store2.remove(projA2.id, ownerA);
  assert.equal(removed?.id, projA2.id);
  assert.deepEqual(store2.getCollapsedProjects(ownerA), []);

  // Reload after delete -> still explicit [] (not null)
  const store3 = createProjectsStore({ filePath });
  assert.deepEqual(store3.getCollapsedProjects(ownerA), []);
  assert.deepEqual(store3.getCollapsedProjects(ownerB), []);

  // Removing a project for an owner who never saved collapsedProjects keeps it null
  const ownerC = "300003";
  const projC1 = store3.create(ownerC, { name: "Delta" });
  assert.equal(store3.getCollapsedProjects(ownerC), null);
  store3.remove(projC1.id, ownerC);
  assert.equal(store3.getCollapsedProjects(ownerC), null);
});

test("routes/projects.mjs: GET /app/api/projects, POST /app/api/projects/collapsed, POST /app/api/projects/delete", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-collapsed-http-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const filePath = path.join(tmpDir, "projects.json");

  const owner = "424242";
  const projectsStore = createProjectsStore({ filePath });
  const proj1 = projectsStore.create(owner, { name: "One" });
  const proj2 = projectsStore.create(owner, { name: "Two" });

  const broadcasts = [];
  const eventBus = {
    broadcast(ow, event, payload) {
      broadcasts.push({ owner: ow, event, payload });
    },
  };
  const db = {
    listSessionsForOwner: () => [],
    clearProjectFromSessions: () => {},
    deleteSessionsByProject: () => [],
  };
  const selfChat = { getHistory: () => [] };
  const chatOrchestrator = {
    queuedTurns: { discard: () => {} },
    abortTurn: async () => {},
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, "http://127.0.0.1");
    const handled = await handleProjectRoutes({
      req,
      res,
      pathname: urlObj.pathname,
      urlObj,
      owner,
      db,
      selfChat,
      chatOrchestrator,
      projectsStore,
      eventBus,
    });
    if (!handled) {
      res.writeHead(404);
      res.end("not found");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // 1. Initial GET returns collapsedProjects: null
  {
    const res = await fetch(`${baseUrl}/app/api/projects`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.collapsedProjects, null);
    assert.equal(data.projects.length, 2);
  }

  // 2. POST /app/api/projects/collapsed with non-array -> 400, no SSE broadcast
  {
    const res = await fetch(`${baseUrl}/app/api/projects/collapsed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ collapsed: { [proj1.id]: true } }),
    });
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.equal(data.error, "collapsed must be an array");
    assert.equal(broadcasts.length, 0);
  }

  // 3. POST /app/api/projects/collapsed success + SSE broadcast + filtering
  {
    const res = await fetch(`${baseUrl}/app/api/projects/collapsed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        collapsed: [proj1.id, "__ungrouped__", "prj_missing", proj1.id],
        clientId: "desktop-1",
      }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data, {
      ok: true,
      collapsedProjects: [proj1.id, "__ungrouped__"],
    });
    assert.equal(broadcasts.length, 1);
    assert.deepEqual(broadcasts[0], {
      owner,
      event: "sessions",
      payload: {
        action: "project_collapsed_changed",
        collapsedProjects: [proj1.id, "__ungrouped__"],
        clientId: "desktop-1",
      },
    });
  }

  // 4. GET /app/api/projects reflects saved collapsedProjects
  {
    const res = await fetch(`${baseUrl}/app/api/projects`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.collapsedProjects, [proj1.id, "__ungrouped__"]);
  }

  // 5. POST /app/api/projects/delete removes deleted project id from collapsedProjects in response
  {
    const res = await fetch(`${baseUrl}/app/api/projects/delete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: proj1.id, mode: "dissolve" }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.deepEqual(data.collapsedProjects, ["__ungrouped__"]);
  }

  // 6. POST /app/api/projects/collapsed accepts body.collapsedProjects = [] (explicit empty)
  {
    const res = await fetch(`${baseUrl}/app/api/projects/collapsed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ collapsedProjects: [], clientId: "desktop-2" }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data, { ok: true, collapsedProjects: [] });
    assert.equal(broadcasts.at(-1).payload.action, "project_collapsed_changed");
    assert.deepEqual(broadcasts.at(-1).payload.collapsedProjects, []);
    assert.equal(broadcasts.at(-1).payload.clientId, "desktop-2");
  }

  // 7. GET /app/api/projects now returns explicit [] (not null)
  {
    const res = await fetch(`${baseUrl}/app/api/projects`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.collapsedProjects, []);
    assert.deepEqual(data.projects.map((p) => p.id), [proj2.id]);
  }
});

test("routes/sessions.mjs: GET /app/api/sessions includes collapsedProjects", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-collapsed-sessions-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const filePath = path.join(tmpDir, "projects.json");

  const owner = "515151";
  const projectsStore = createProjectsStore({ filePath });
  const proj1 = projectsStore.create(owner, { name: "Alpha" });

  const db = {
    listSessionsForOwner: () => [],
    getSubagentSummariesForOwner: () => new Map(),
    sessionBranches: () => new Map(),
    getAllDraftStatesForOwner: () => new Map(),
  };
  const chatOrchestrator = {
    chatWaits: { countBySessionForOwner: () => new Map() },
  };
  const adminService = {
    isAdmin: () => false,
    getRights: () => ({}),
  };
  const eventBus = {
    currentSeq: () => 7,
  };
  const mediaStore = {
    registerFile: () => null,
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, "http://127.0.0.1");
    const handled = await handleSessionRoutes({
      req,
      res,
      pathname: urlObj.pathname,
      urlObj,
      owner,
      db,
      chatOrchestrator,
      adminService,
      projectsStore,
      mediaStore,
      eventBus,
      vmOpts: {},
    });
    if (!handled) {
      res.writeHead(404);
      res.end("not found");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Initially null
  {
    const res = await fetch(`${baseUrl}/app/api/sessions`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.collapsedProjects, null);
    assert.equal(data.seq, 7);
  }

  // After saving collapsed projects
  projectsStore.setCollapsedProjects(owner, [proj1.id, "__ungrouped__"]);
  {
    const res = await fetch(`${baseUrl}/app/api/sessions`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.collapsedProjects, [proj1.id, "__ungrouped__"]);
  }

  // After explicitly expanding all projects
  projectsStore.setCollapsedProjects(owner, []);
  {
    const res = await fetch(`${baseUrl}/app/api/sessions`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.deepEqual(data.collapsedProjects, []);
  }
});

test("public/modules/collapsed-projects.js: normalization, storage migration/save and server reconciliation", () => {
  assert.equal(LEGACY_COLLAPSED_PROJECTS_KEY, "amadeus.collapsedProjects");
  assert.equal(collapsedProjectsPrefKey("12345"), "amadeus.collapsedProjects.12345");
  assert.equal(collapsedProjectsPrefKey(""), "amadeus.collapsedProjects");
  assert.equal(collapsedProjectsPrefKey(null), "amadeus.collapsedProjects");
  assert.equal(collapsedProjectsPrefKey(undefined), "amadeus.collapsedProjects");

  // normalizeCollapsedMap
  assert.deepEqual(
    normalizeCollapsedMap(["p1", "  __ungrouped__  ", "p1", "", "   ", null, 42]),
    { p1: true, __ungrouped__: true }
  );
  assert.deepEqual(
    normalizeCollapsedMap({ p1: true, p2: false, p3: 1, p4: 0, "": true, "  ": true }),
    { p1: true, p3: true }
  );
  assert.deepEqual(normalizeCollapsedMap(null), {});
  assert.deepEqual(normalizeCollapsedMap(undefined), {});
  assert.deepEqual(normalizeCollapsedMap("p1"), {});
  assert.deepEqual(normalizeCollapsedMap(123), {});
  assert.deepEqual(normalizeCollapsedMap(true), {});

  // collapsedMapToIds
  assert.deepEqual(collapsedMapToIds({ p1: true, p2: false, __ungrouped__: 1 }), ["p1", "__ungrouped__"]);
  assert.deepEqual(collapsedMapToIds(["p1"]), []);
  assert.deepEqual(collapsedMapToIds(null), []);

  // loadCollapsedProjectsFromStorage: owner key takes precedence over legacy key
  {
    const storage = makeMemoryStorage({
      [LEGACY_COLLAPSED_PROJECTS_KEY]: JSON.stringify({ legacy: true }),
      "amadeus.collapsedProjects.777": JSON.stringify({ p1: true }),
    });
    assert.deepEqual(loadCollapsedProjectsFromStorage("777", storage), { p1: true });
    assert.deepEqual(loadCollapsedProjectsFromStorage("", storage), { legacy: true });
  }

  // loadCollapsedProjectsFromStorage: explicit empty owner key does NOT fall back to legacy
  {
    const storage = makeMemoryStorage({
      [LEGACY_COLLAPSED_PROJECTS_KEY]: JSON.stringify({ legacy: true }),
      "amadeus.collapsedProjects.777": JSON.stringify({}),
    });
    assert.deepEqual(loadCollapsedProjectsFromStorage("777", storage), {});
  }

  // loadCollapsedProjectsFromStorage: missing owner key falls back to legacy key
  {
    const storage = makeMemoryStorage({
      [LEGACY_COLLAPSED_PROJECTS_KEY]: JSON.stringify({ p1: true, __ungrouped__: true }),
    });
    assert.deepEqual(loadCollapsedProjectsFromStorage("777", storage), {
      p1: true,
      __ungrouped__: true,
    });
  }

  // loadCollapsedProjectsFromStorage: broken JSON and missing/throwing storage
  {
    const broken = makeMemoryStorage({
      "amadeus.collapsedProjects.777": "{broken json",
    });
    assert.deepEqual(loadCollapsedProjectsFromStorage("777", broken), {});
    assert.deepEqual(loadCollapsedProjectsFromStorage("777", null), {});
    const throwing = {
      getItem() {
        throw new Error("denied");
      },
    };
    assert.deepEqual(loadCollapsedProjectsFromStorage("777", throwing), {});
  }

  // saveCollapsedProjectsToStorage: writes both owner key and legacy key
  {
    const storage = makeMemoryStorage();
    const saved = saveCollapsedProjectsToStorage("777", { p1: true, p2: false, __ungrouped__: 1 }, storage);
    assert.deepEqual(saved, { p1: true, __ungrouped__: true });
    assert.deepEqual(JSON.parse(storage.getItem("amadeus.collapsedProjects.777")), {
      p1: true,
      __ungrouped__: true,
    });
    assert.deepEqual(JSON.parse(storage.getItem(LEGACY_COLLAPSED_PROJECTS_KEY)), {
      p1: true,
      __ungrouped__: true,
    });

    // Without owner: updates only legacy key
    saveCollapsedProjectsToStorage(null, ["p9"], storage);
    assert.deepEqual(JSON.parse(storage.getItem(LEGACY_COLLAPSED_PROJECTS_KEY)), { p9: true });
    assert.deepEqual(JSON.parse(storage.getItem("amadeus.collapsedProjects.777")), {
      p1: true,
      __ungrouped__: true,
    });
  }

  // reconcileServerCollapsedProjects
  {
    // Server authoritative with non-empty array
    const r1 = reconcileServerCollapsedProjects({
      serverCollapsed: ["p1", "__ungrouped__"],
      localMap: { p2: true },
      validProjectIds: ["p1", "p2"],
    });
    assert.deepEqual(r1, {
      map: { p1: true, __ungrouped__: true },
      shouldMigrateToServer: false,
    });

    // Server authoritative with explicit empty array (overrides stale local cache)
    const r2 = reconcileServerCollapsedProjects({
      serverCollapsed: [],
      localMap: { p1: true, __ungrouped__: true },
      validProjectIds: ["p1"],
    });
    assert.deepEqual(r2, {
      map: {},
      shouldMigrateToServer: false,
    });

    // Server null -> migrate filtered localMap (Array validProjectIds)
    const r3 = reconcileServerCollapsedProjects({
      serverCollapsed: null,
      localMap: { p1: true, stale: true, __ungrouped__: true },
      validProjectIds: ["p1", "p2"],
    });
    assert.deepEqual(r3, {
      map: { p1: true, __ungrouped__: true },
      shouldMigrateToServer: true,
    });

    // Server null with Set validProjectIds and only stale local entries -> no migration
    const r4 = reconcileServerCollapsedProjects({
      serverCollapsed: null,
      localMap: { stale: true },
      validProjectIds: new Set(["p1"]),
    });
    assert.deepEqual(r4, {
      map: {},
      shouldMigrateToServer: false,
    });
  }
});
