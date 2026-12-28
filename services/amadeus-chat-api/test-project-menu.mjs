import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";

test("project-menu removes extra vertical blank rows and wraps cleanly", async (t) => {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/")
        ? new URL("./public/" + spec.slice(5), import.meta.url).href
        : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());

  const { buildModalOverlay } = await import("./public/modules/modals.js");

  for (const cols of [32, 48, 56, 80, 120]) {
    for (const rows of [20, 40]) {
      const state = {
        cols,
        rows,
        projects: [{ id: "p1", name: "RISK OF TRAIN", introWords: "hello" }],
        sessions: [
          { key: "s1", projectId: "p1", unread: true, lastTurnStatus: "complete" },
        ],
        modal: { kind: "project-menu", projectId: "p1" },
      };

      const overlay = buildModalOverlay({
        state,
        frame: { focus() {} },
        draw() {},
        isSessionWorking: () => false,
        markProjectRead: async () => 1,
      });

      assert.ok(overlay, `overlay should build for ${cols}x${rows}`);
      const byId = (id) => overlay.items.find((i) => i.id === id);
      const box = byId("pm-box");
      assert.equal(box.dividers.length, 1, `single divider at ${cols}x${rows}`);
      const [div1] = box.dividers;

      const ren = byId("pm-ren");
      const def = byId("pm-def");
      const introBtn = byId("pm-intro");
      const readBtn = byId("pm-read");
      const disBtn = byId("pm-dis");
      const delBtn = byId("pm-del");

      // Top section: no blank row above, no blank row between wrapped rows, no blank row before div1
      assert.equal(ren.y, 1, `ren.y at ${cols}x${rows}`);
      assert.equal(introBtn.text, "[вступительный промпт]");
      const topYs = [...new Set([ren.y, def.y, introBtn.y])].sort((a, b) => a - b);
      for (let i = 1; i < topYs.length; i++) {
        assert.equal(topYs[i] - topYs[i - 1], 1, `no blank row between top rows at ${cols}x${rows}`);
      }
      assert.equal(div1, Math.max(...topYs) + 1, `div1 right after top buttons at ${cols}x${rows}`);

      // Bottom section: starts right after div1, step=1 when wrapped, bottom border right after last row
      const bots = [readBtn, disBtn, delBtn];
      assert.equal(readBtn.text, "[прочесть]");
      assert.equal(readBtn.y, div1 + 1);
      const botYs = [...new Set(bots.map((b) => b.y))].sort((a, b) => a - b);
      for (let i = 1; i < botYs.length; i++) {
        assert.equal(botYs[i] - botYs[i - 1], 1, `no blank row between bottom rows at ${cols}x${rows}`);
      }
      assert.equal(overlay.height, Math.max(...botYs) + 2, `no blank row before bottom border at ${cols}x${rows}`);

      if (cols >= 80) {
        assert.equal(botYs.length, 1, "all 3 bottom buttons fit on one row at standard width");
        assert.ok(readBtn.x < disBtn.x && disBtn.x < delBtn.x);
      }
    }
  }
});

test("getUnreadProjectSessions and (прочесть) button behavior", async (t) => {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/")
        ? new URL("./public/" + spec.slice(5), import.meta.url).href
        : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());

  const { buildModalOverlay, getUnreadProjectSessions } = await import("./public/modules/modals.js");

  const sessions = [
    { key: "root-read", projectId: "p1", unread: false },
    { key: "root-unread", projectId: "p1", unread: true, lastTurnStatus: "complete" },
    { key: "child-unread", projectId: "", parentKey: "root-read", unread: true, lastTurnStatus: "complete" },
    { key: "working-unread", projectId: "p1", unread: true, hasActiveRun: true },
    { key: "other-proj", projectId: "p2", unread: true, lastTurnStatus: "complete" },
    { key: "child-other", projectId: "p1", parentKey: "other-proj", unread: true, lastTurnStatus: "complete" },
  ];

  const found = getUnreadProjectSessions(sessions, "p1", (s) => Boolean(s.hasActiveRun));
  assert.deepEqual(
    found.map((s) => s.key),
    ["root-unread", "child-unread"]
  );

  // Disabled when no unread dialogs in project
  const stateEmpty = {
    cols: 100,
    rows: 40,
    projects: [{ id: "p1", name: "DEMO", introWords: "" }],
    sessions: [{ key: "s1", projectId: "p1", unread: false }],
    modal: { kind: "project-menu", projectId: "p1" },
  };
  const emptyOverlay = buildModalOverlay({
    state: stateEmpty,
    draw() {},
    isSessionWorking: () => false,
    markProjectRead: async () => 0,
  });
  assert.equal(emptyOverlay.items.find((i) => i.id === "pm-read").disabled, true);

  // Enabled when unread dialogs exist; closes modal if intro is not dirty
  const calls = [];
  const stateClean = {
    cols: 100,
    rows: 40,
    projects: [{ id: "p1", name: "DEMO", introWords: "abc" }],
    sessions: [{ key: "s1", projectId: "p1", unread: true, lastTurnStatus: "complete" }],
    modal: { kind: "project-menu", projectId: "p1" },
  };
  const cleanOverlay = buildModalOverlay({
    state: stateClean,
    draw() {},
    isSessionWorking: () => false,
    markProjectRead: async (pid) => {
      calls.push(pid);
      stateClean.sessions[0].unread = false;
      return 1;
    },
  });
  const readBtn = cleanOverlay.items.find((i) => i.id === "pm-read");
  assert.equal(readBtn.disabled, false);
  await readBtn.onActivate();
  assert.deepEqual(calls, ["p1"]);
  assert.equal(stateClean.modal, null);
});

test("project-defaults and project-create match new-dialog grid and support nodeId + readIntroWords", async (t) => {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/")
        ? new URL("./public/" + spec.slice(5), import.meta.url).href
        : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());

  const { buildModalOverlay } = await import("./public/modules/modals.js");

  for (const cols of [34, 48, 59, 60, 70, 100]) {
    for (const rows of [24, 40]) {
      for (const count of [1, 2]) {
        const nodes = [
          { id: "nd1", online: true, engines: ["codex", "agy"] },
          { id: "nd2", name: "sky", online: true, engines: ["agy"] },
        ].slice(0, count);
        const state = {
          cols,
          rows,
          models: [{ id: "openai/gpt-6.3-astra" }, { id: "agy/gemini-4-neon" }],
          nodeModels: { nd2: [{ id: "agy/remote" }] },
          me: { agyEnabled: true, codexEnabled: true },
          nodes,
          projects: [{ id: "p1", name: "AMADEUS", defaults: { nodeId: "nd1", engine: "codex" } }],
          modal: { kind: "project-defaults", projectId: "p1", nodeId: "nd1", engine: "codex", readIntroWords: true },
        };

        const snapshot = () => {
          const overlay = buildModalOverlay({ state, draw() {} });
          assert.ok(overlay.height < rows, `pd fits ${cols}x${rows} (h=${overlay.height})`);
          const box = overlay.items.find((i) => i.id === "pd-box");
          assert.equal(box.dividers.length, 2);
          const [topDiv, modelDiv] = box.dividers;
          const controls = overlay.items.filter(
            (i) => i.type === "menu" || ["pd-ws", "pd-mcp", "pd-tg", "pd-intro"].includes(i.id)
          );
          const find = (id) => controls.find((i) => i.id === id);
          assert.equal(Boolean(find("pd-node")), count === 2);
          assert.match(find("pd-engine").text, /^\[движок:(cdx|agy)\]$/);
          assert.match(find("pd-model").text, /^\[модель:/);
          assert.match(find("pd-think").text, /^\[усердие:/);
          assert.match(find("pd-ws").text, /^\[среда:/);
          assert.match(find("pd-mcp").text, /^\[мсп/);
          if (cols >= 60) assert.equal(find("pd-intro").text, `[читать вступительный промпт проекта: ${state.modal.readIntroWords !== false ? "вкл" : "выкл"}]`);
          for (const id of [...(count === 2 ? ["pd-node"] : []), "pd-engine", "pd-model", "pd-think"]) {
            assert.ok(find(id).y > topDiv && find(id).y < modelDiv, `${id} in top section at ${cols}x${rows}`);
          }
          for (const id of ["pd-ws", "pd-mcp", "pd-tg", "pd-perm", "pd-intro"]) {
            assert.ok(find(id).y > modelDiv && find(id).y < overlay.height - 1, `${id} in bottom section at ${cols}x${rows}`);
          }
          const xs = [...new Set(controls.map((i) => i.x))];
          assert.equal(xs.length, cols >= 60 ? 2 : 1);
          assert.equal(find("pd-engine").x, count === 2 ? find("pd-think").x : 3);
          assert.equal(find("pd-mcp").x, find("pd-think").x);
          assert.equal(find("pd-perm").x, find("pd-think").x);
          for (const item of controls) {
            assert.ok(item.x + item.text.length <= overlay.width - 3, `${item.id} fits width at ${cols}x${rows}`);
          }
          return controls.map((i) => [i.id, i.x, i.y]);
        };

        const baseline = snapshot();
        Object.assign(state.modal, {
          engine: "agy",
          model: "agy/very-long-model-name-check",
          autoApprove: true,
          mirrorTelegram: false,
          readIntroWords: false,
          workspace: { mode: "pc", name: "Kurisu", deviceLabel: "DESKTOP-U98VK0F" },
        });
        assert.deepEqual(snapshot(), baseline);
      }
    }
  }

  // Saving project-defaults persists nodeId and readIntroWords and enables Apply on change
  const savedPatches = [];
  const pdState = {
    cols: 100,
    rows: 40,
    models: [{ id: "openai/gpt-6.3-astra" }, { id: "agy/gemini-4-neon" }],
    nodeModels: { nd2: [{ id: "agy/remote" }] },
    me: { agyEnabled: true, codexEnabled: true },
    nodes: [
      { id: "nd1", online: true, engines: ["codex", "agy"] },
      { id: "nd2", name: "sky", online: true, engines: ["agy"] },
    ],
    projects: [{ id: "p1", name: "AMADEUS", defaults: { nodeId: "nd1", engine: "codex", readIntroWords: true } }],
    modal: { kind: "project-defaults", projectId: "p1", nodeId: "nd1", engine: "codex", readIntroWords: true },
  };
  const pdCtx = {
    state: pdState,
    draw() {},
    saveProjectSettings: async (id, patch) => {
      savedPatches.push([id, patch]);
    },
  };
  const pdInitial = buildModalOverlay(pdCtx);
  assert.equal(pdInitial.items.find((i) => i.id === "pd-save").disabled, true);
  pdInitial.items.find((i) => i.id === "pd-node").options.find((o) => o.text.includes("sky")).onActivate();
  pdInitial.items.find((i) => i.id === "pd-intro").onActivate();
  const pdAfter = buildModalOverlay(pdCtx);
  assert.equal(pdAfter.items.find((i) => i.id === "pd-save").disabled, false);
  assert.match(pdAfter.items.find((i) => i.id === "pd-hint").text, /откат/);
  await pdAfter.items.find((i) => i.id === "pd-save").onActivate();
  assert.equal(savedPatches.length, 1);
  assert.equal(savedPatches[0][0], "p1");
  assert.equal(savedPatches[0][1].defaults.nodeId, "nd2");
  assert.equal(savedPatches[0][1].defaults.engine, "agy");
  assert.equal(savedPatches[0][1].defaults.model, "agy/remote");
  assert.equal(savedPatches[0][1].defaults.readIntroWords, false);

  // project-create shares the same defaults layout and submits nodeId + readIntroWords
  const createdProjects = [];
  const pcState = {
    cols: 100,
    rows: 40,
    models: [{ id: "openai/gpt-6.3-astra" }, { id: "agy/gemini-4-neon" }],
    nodeModels: { nd2: [{ id: "agy/remote" }] },
    me: { agyEnabled: true, codexEnabled: true },
    nodes: [
      { id: "nd1", online: true, engines: ["codex", "agy"] },
      { id: "nd2", name: "sky", online: true, engines: ["agy"] },
    ],
    projects: [],
    modal: { kind: "project-create", name: "LAB", nodeId: "nd1", engine: "codex", readIntroWords: true, introWords: "hi" },
  };
  const pcCtx = {
    state: pcState,
    frame: { focus() {} },
    draw() {},
    showNotice() {},
    createCustomProject: async (...args) => {
      createdProjects.push(args);
    },
  };
  const pcOverlay = buildModalOverlay(pcCtx);
  const pcBox = pcOverlay.items.find((i) => i.id === "pc-box");
  assert.equal(pcBox.dividers.length, 3);
  pcOverlay.items.find((i) => i.id === "pc-node").options.find((o) => o.text.includes("sky")).onActivate();
  pcOverlay.items.find((i) => i.id === "pc-intro").onActivate();
  const pcOverlay2 = buildModalOverlay(pcCtx);
  assert.ok(pcOverlay2.items.find((i) => i.id === "pc-intro-btn").y > pcOverlay2.items.find((i) => i.id === "pc-box").dividers[2]);
  await pcOverlay2.items.find((i) => i.id === "pc-ok").onActivate();
  assert.equal(createdProjects.length, 1);
  assert.equal(createdProjects[0][0], "LAB");
  assert.equal(createdProjects[0][1].nodeId, "nd2");
  assert.equal(createdProjects[0][1].engine, "agy");
  assert.equal(createdProjects[0][1].readIntroWords, false);
  assert.equal(createdProjects[0][2], "hi");
  assert.deepEqual(createdProjects[0][3], {
    subchatIntroWords: "",
    introChatMode: "on",
    introSubchatMode: "copy",
  });
});

test("project-intro modal supports chat/subchat modes, split layout, saving and project-create return", async (t) => {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      const url = spec.startsWith("/app/")
        ? new URL("./public/" + spec.slice(5), import.meta.url).href
        : spec;
      return next(url, ctx);
    },
  });
  t.after(() => hook.deregister());

  const { buildModalOverlay } = await import("./public/modules/modals.js");

  // Open project-intro from project-menu
  const saved = [];
  const state = {
    cols: 120,
    rows: 40,
    projects: [
      {
        id: "p1",
        name: "AMADEUS",
        introWords: "chat intro",
        subchatIntroWords: "sub intro",
        introChatMode: "on",
        introSubchatMode: "copy",
      },
    ],
    sessions: [],
    modal: { kind: "project-menu", projectId: "p1" },
  };
  const ctx = {
    state,
    frame: { focus() {} },
    draw() {},
    saveProjectSettings: async (id, patch) => {
      saved.push([id, patch]);
      Object.assign(state.projects[0], patch);
      return true;
    },
  };

  const menuOverlay = buildModalOverlay(ctx);
  menuOverlay.items.find((i) => i.id === "pm-intro").onActivate();
  assert.equal(state.modal.kind, "project-intro");

  // Default: chat=on, subchat=copy -> 1 textarea (pi-chat-input), save disabled initially
  let ov = buildModalOverlay(ctx);
  let byId = (id) => ov.items.find((i) => i.id === id);
  assert.equal(byId("pi-chat-mode").text, "[чаты: есть]");
  assert.equal(byId("pi-subchat-mode").text, "[подчаты: копировать]");
  assert.equal(byId("pi-chat-mode").options.length, 2);
  assert.equal(byId("pi-subchat-mode").options.length, 3);
  assert.ok(byId("pi-chat-input"));
  assert.equal(byId("pi-subchat-input"), undefined);
  assert.equal(byId("pi-save").disabled, true);

  // Switch subchat to "есть" -> 2 textareas split side-by-side on wide screen
  byId("pi-subchat-mode").options[0].onActivate();
  ov = buildModalOverlay(ctx);
  byId = (id) => ov.items.find((i) => i.id === id);
  assert.equal(byId("pi-subchat-mode").text, "[подчаты: есть]");
  const chatIn = byId("pi-chat-input");
  const subIn = byId("pi-subchat-input");
  const vsep = byId("pi-vsep-top");
  assert.ok(chatIn && subIn && vsep, "both inputs and vertical divider rendered");
  assert.equal(chatIn.y, subIn.y, "side-by-side inputs share top row");
  assert.ok(chatIn.x + chatIn.width < vsep.x && vsep.x < subIn.x, "inputs sit on opposite sides of vertical divider");
  assert.equal(byId("pi-save").disabled, false);

  // On narrow screen (< 58 cols), two fields split vertically with horizontal divider
  state.cols = 46;
  ov = buildModalOverlay(ctx);
  byId = (id) => ov.items.find((i) => i.id === id);
  assert.equal(byId("pi-box").dividers.length, 2, "vertical split uses horizontal mid divider");
  assert.ok(byId("pi-chat-input").y < byId("pi-box").dividers[1]);
  assert.ok(byId("pi-subchat-input").y > byId("pi-box").dividers[1]);

  // Edit subchat text and save
  state.cols = 120;
  ov = buildModalOverlay(ctx);
  byId = (id) => ov.items.find((i) => i.id === id);
  byId("pi-subchat-input").onInput("new subchat intro");
  await buildModalOverlay(ctx).items.find((i) => i.id === "pi-save").onActivate();
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0], [
    "p1",
    {
      introChatMode: "on",
      introSubchatMode: "on",
      introWords: "chat intro",
      subchatIntroWords: "new subchat intro",
    },
  ]);
  assert.equal(state.modal, null);

  // chat=off, subchat=on -> only subchat textarea
  state.modal = {
    kind: "project-intro",
    projectId: "p1",
    introChatMode: "off",
    introSubchatMode: "on",
    introWords: "chat intro",
    subchatIntroWords: "only sub",
    initial: { introChatMode: "off", introSubchatMode: "on", introWords: "chat intro", subchatIntroWords: "only sub" },
  };
  ov = buildModalOverlay(ctx);
  assert.equal(ov.items.find((i) => i.id === "pi-chat-input"), undefined);
  assert.ok(ov.items.find((i) => i.id === "pi-subchat-input"));

  // chat=off, subchat=off / copy -> 0 textareas, empty notice shown
  for (const subMode of ["off", "copy"]) {
    state.modal.introSubchatMode = subMode;
    ov = buildModalOverlay(ctx);
    assert.equal(ov.items.find((i) => i.id === "pi-chat-input"), undefined);
    assert.equal(ov.items.find((i) => i.id === "pi-subchat-input"), undefined);
    assert.ok(ov.items.find((i) => i.id === "pi-empty-0"));
  }

  // Opening from project-create returns changes back to project-create modal
  const createModal = {
    kind: "project-create",
    name: "NEWP",
    nodeId: "nd1",
    engine: "codex",
    readIntroWords: true,
    introWords: "",
  };
  state.modal = createModal;
  const createOv = buildModalOverlay(ctx);
  createOv.items.find((i) => i.id === "pc-intro-btn").onActivate();
  assert.equal(state.modal.kind, "project-intro");
  let piOv = buildModalOverlay(ctx);
  piOv.items.find((i) => i.id === "pi-chat-input").onInput("main prompt");
  piOv.items.find((i) => i.id === "pi-subchat-mode").options[1].onActivate(); // off
  piOv = buildModalOverlay(ctx);
  await piOv.items.find((i) => i.id === "pi-save").onActivate();
  assert.equal(state.modal, createModal);
  assert.equal(createModal.introWords, "main prompt");
  assert.equal(createModal.introChatMode, "on");
  assert.equal(createModal.introSubchatMode, "off");
});

test("resolveProjectIntroWords and projectsStore persist chat/subchat intro modes", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createProjectsStore, resolveProjectIntroWords } = await import("./projects.mjs");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-proj-intro-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const filePath = path.join(tmp, "projects.json");
  const owner = "2002";

  // Legacy project file without mode fields defaults to chat=on, subchat=copy
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      projects: [{ id: "prj_legacy", owner, name: "OLD", introWords: "legacy intro", defaults: {} }],
    }),
    "utf8"
  );
  const store1 = createProjectsStore({ filePath });
  const legacyProj = store1.getForOwner("prj_legacy", owner);
  assert.equal(legacyProj.introChatMode, "on");
  assert.equal(legacyProj.introSubchatMode, "copy");
  assert.equal(legacyProj.subchatIntroWords, "");
  assert.equal(resolveProjectIntroWords(legacyProj, { isSubchat: false }), "legacy intro");
  assert.equal(resolveProjectIntroWords(legacyProj, { isSubchat: true }), "legacy intro");

  // Patch to separate chat and subchat prompts, verify persistence
  store1.patch("prj_legacy", owner, {
    introWords: "for chats",
    subchatIntroWords: "for subchats",
    introChatMode: "on",
    introSubchatMode: "on",
  });
  const store2 = createProjectsStore({ filePath });
  const reloaded = store2.getForOwner("prj_legacy", owner);
  assert.equal(reloaded.introChatMode, "on");
  assert.equal(reloaded.introSubchatMode, "on");
  assert.equal(reloaded.introWords, "for chats");
  assert.equal(reloaded.subchatIntroWords, "for subchats");

  // Exhaustive matrix of all 6 mode combinations
  const base = { introWords: "CHAT", subchatIntroWords: "SUB" };
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "on", introSubchatMode: "copy" }, { isSubchat: false }), "CHAT");
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "on", introSubchatMode: "copy" }, { isSubchat: true }), "CHAT");
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "on", introSubchatMode: "off" }, { isSubchat: false }), "CHAT");
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "on", introSubchatMode: "off" }, { isSubchat: true }), "");
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "on", introSubchatMode: "on" }, { isSubchat: false }), "CHAT");
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "on", introSubchatMode: "on" }, { isSubchat: true }), "SUB");
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "off", introSubchatMode: "on" }, { isSubchat: false }), "");
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "off", introSubchatMode: "on" }, { isSubchat: true }), "SUB");
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "off", introSubchatMode: "off" }, { isSubchat: false }), "");
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "off", introSubchatMode: "off" }, { isSubchat: true }), "");
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "off", introSubchatMode: "copy" }, { isSubchat: false }), "");
  assert.equal(resolveProjectIntroWords({ ...base, introChatMode: "off", introSubchatMode: "copy" }, { isSubchat: true }), "");
});

test("projects store and createDialog persist and inherit nodeId and readIntroWords", async (t) => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { createProjectsStore } = await import("./projects.mjs");
  const { createDialog } = await import("./create-dialog.mjs");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-proj-defs-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const filePath = path.join(tmp, "projects.json");
  const owner = "1001";

  const store1 = createProjectsStore({ filePath });
  const proj = store1.create(owner, {
    name: "NODE_PROJ",
    defaults: { nodeId: "nd2", engine: "agy", readIntroWords: false },
  });
  assert.equal(proj.defaults.nodeId, "nd2");
  assert.equal(proj.defaults.readIntroWords, false);

  const ug = store1.setUngroupedDefaults(owner, { nodeId: "nd2", readIntroWords: false });
  assert.equal(ug.nodeId, "nd2");
  assert.equal(ug.readIntroWords, false);

  const store2 = createProjectsStore({ filePath });
  assert.equal(store2.getForOwner(proj.id, owner).defaults.nodeId, "nd2");
  assert.equal(store2.getForOwner(proj.id, owner).defaults.readIntroWords, false);
  assert.equal(store2.getUngroupedDefaults(owner).nodeId, "nd2");
  assert.equal(store2.getUngroupedDefaults(owner).readIntroWords, false);

  const created = [];
  const fakeDb = {
    createSession(_ow, payload) {
      created.push(payload);
      return { key: `s_${created.length}`, ...payload };
    },
    setSessionParent() {},
    setDraft() {},
  };
  const fakeNodes = {
    lookup(_ow, id) {
      return { id, online: true, engines: ["codex", "agy"] };
    },
    resolve() {
      return { listModels: async () => [{ id: "agy/remote" }] };
    },
    checkWorkspace() {},
  };
  const fakeAdmin = {
    isAdmin: () => true,
    hasCodexAccess: () => true,
    hasAgyAccess: () => true,
    getRights: () => ({ exec: true }),
  };

  await createDialog({
    nodes: fakeNodes,
    owner,
    body: { title: "inherited", projectId: proj.id, mirrorTelegram: false },
    db: fakeDb,
    projectsStore: store2,
    adminService: fakeAdmin,
    agyEngine: { listModels: async () => [] },
    codexEngine: { listModels: async () => [] },
    telegramBridge: { ensureTopicForSession: async () => null },
    eventBus: { broadcast() {} },
    resolveRequestedWorkspace: async () => ({ mode: "none" }),
  });
  assert.equal(created[0].nodeId, "nd2");
  assert.equal(created[0].readIntroWords, false);

  await createDialog({
    nodes: fakeNodes,
    owner,
    body: { title: "override", projectId: proj.id, nodeId: "nd1", readIntroWords: true, mirrorTelegram: false },
    db: fakeDb,
    projectsStore: store2,
    adminService: fakeAdmin,
    agyEngine: { listModels: async () => [] },
    codexEngine: { listModels: async () => [] },
    telegramBridge: { ensureTopicForSession: async () => null },
    eventBus: { broadcast() {} },
    resolveRequestedWorkspace: async () => ({ mode: "none" }),
  });
  assert.equal(created[1].nodeId, "nd1");
  assert.equal(created[1].readIntroWords, true);

  // Subagent dialogs (caller present) disable Telegram sync by default even when the project/ungrouped defaults enable it
  const tgCalls = [];
  const branchCalls = [];
  const fakeDbWithTg = {
    createSession(_ow, payload) {
      created.push(payload);
      return { key: `s_${created.length}`, ...payload };
    },
    getSession(key) {
      return { key };
    },
    setSessionParent(_ow, childKey, parentKey, _legacy, opts) {
      branchCalls.push({ childKey, parentKey, opts });
    },
    setDraft() {},
  };
  const fakeTg = {
    async ensureTopicForSession(key) {
      tgCalls.push(key);
      return { key, tgThreadId: 777, tgMirrorEnabled: true };
    },
  };
  const projWithTg = store2.create(owner, {
    name: "TG_ON_PROJ",
    defaults: { engine: "agy", mirrorTelegram: true },
  });
  const manualRes = await createDialog({
    nodes: fakeNodes,
    owner,
    body: { title: "manual-with-tg", projectId: projWithTg.id },
    db: fakeDbWithTg,
    projectsStore: store2,
    adminService: fakeAdmin,
    agyEngine: { listModels: async () => [] },
    codexEngine: { listModels: async () => [] },
    telegramBridge: fakeTg,
    eventBus: { broadcast() {} },
    resolveRequestedWorkspace: async () => ({ mode: "none" }),
  });
  assert.equal(manualRes.telegramCreated, true);
  assert.equal(tgCalls.length, 1);

  const subRes = await createDialog({
    nodes: fakeNodes,
    owner,
    body: { title: "subagent-in-tg-project" },
    caller: { key: "parent_1", projectId: projWithTg.id, engine: "agy", nodeId: "nd1", model: "agy/remote" },
    db: fakeDbWithTg,
    projectsStore: store2,
    adminService: fakeAdmin,
    agyEngine: { listModels: async () => [] },
    codexEngine: { listModels: async () => [] },
    telegramBridge: fakeTg,
    eventBus: { broadcast() {} },
    resolveRequestedWorkspace: async () => ({ mode: "none" }),
  });
  assert.equal(subRes.telegramCreated, false);
  assert.equal(tgCalls.length, 1);
  assert.equal(branchCalls.at(-1)?.opts?.muted, true);

  const subUngroupedRes = await createDialog({
    nodes: fakeNodes,
    owner,
    body: { title: "subagent-ungrouped", projectId: null },
    caller: { key: "parent_1", projectId: projWithTg.id, engine: "agy", nodeId: "nd1", model: "agy/remote" },
    db: fakeDbWithTg,
    projectsStore: store2,
    adminService: fakeAdmin,
    agyEngine: { listModels: async () => [] },
    codexEngine: { listModels: async () => [] },
    telegramBridge: fakeTg,
    eventBus: { broadcast() {} },
    resolveRequestedWorkspace: async () => ({ mode: "none" }),
  });
  assert.equal(subUngroupedRes.telegramCreated, false);
  assert.equal(tgCalls.length, 1);
  assert.equal(branchCalls.at(-1)?.opts?.muted, true);
});
