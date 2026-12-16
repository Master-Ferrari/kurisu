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
      const [div1, div2] = box.dividers;

      const ren = byId("pm-ren");
      const def = byId("pm-def");
      const introLbl = byId("intro-label");
      const introInput = byId("intro-input");
      const saveBtn = byId("pm-save-intro");
      const readBtn = byId("pm-read");
      const disBtn = byId("pm-dis");
      const delBtn = byId("pm-del");

      // Top section: no blank row above, no blank row between wrapped rows, no blank row before div1
      assert.equal(ren.y, 1, `ren.y at ${cols}x${rows}`);
      assert.ok(def.y === 1 || def.y === 2, `def.y=${def.y} at ${cols}x${rows}`);
      assert.equal(div1, def.y + 1, `div1 right after top buttons at ${cols}x${rows}`);

      // Intro section: label right after div1, textarea right after label, div2 right after textarea/save
      assert.equal(introLbl.y, div1 + 1);
      assert.equal(introInput.y, introLbl.y + 1);
      const saveInline = saveBtn.y === introLbl.y;
      if (saveInline) {
        assert.equal(div2, introInput.y + introInput.height);
      } else {
        assert.equal(saveBtn.y, introInput.y + introInput.height);
        assert.equal(div2, saveBtn.y + 1);
      }

      // Bottom section: starts right after div2, step=1 when wrapped, bottom border right after last row
      const bots = [readBtn, disBtn, delBtn];
      assert.equal(readBtn.text, "[прочесть]");
      assert.equal(readBtn.y, div2 + 1);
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

  // Keeps modal open when intro words have unsaved edits
  const stateDirty = {
    cols: 100,
    rows: 40,
    projects: [{ id: "p1", name: "DEMO", introWords: "abc" }],
    sessions: [{ key: "s1", projectId: "p1", unread: true, lastTurnStatus: "complete" }],
    modal: { kind: "project-menu", projectId: "p1", introWords: "abc edited" },
  };
  const dirtyOverlay = buildModalOverlay({
    state: stateDirty,
    draw() {},
    isSessionWorking: () => false,
    markProjectRead: async (pid) => {
      calls.push(pid);
      stateDirty.sessions[0].unread = false;
      return 1;
    },
  });
  await dirtyOverlay.items.find((i) => i.id === "pm-read").onActivate();
  assert.deepEqual(calls, ["p1", "p1"]);
  assert.ok(stateDirty.modal, "modal stays open to preserve unsaved introWords");
  assert.equal(stateDirty.modal.busy, false);
});
