import assert from "node:assert/strict";
import module from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  MESSAGE_BUBBLE_MAX_COLS,
  MESSAGE_BUBBLE_MIN_COMFORT_COLS,
  MESSAGE_BUBBLE_WIDTH_RATIO,
  MESSAGE_TRACK_MAX_COLS,
  resolveMessageBubbleBodyWidth,
  resolveMessageTrackLayout,
} from "./public/modules/formatters.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
if (typeof module.registerHooks === "function") {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("/app/")) {
        const clean = specifier.slice("/app/".length).split("?")[0];
        return { url: pathToFileURL(path.join(publicDir, clean)).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}
const { buildMessageItems, formatToolsSummary } = await import("./public/modules/messages.js");

test("resolveMessageTrackLayout caps horizontal feed track at 180 cols and centers it beyond that", () => {
  assert.equal(MESSAGE_TRACK_MAX_COLS, 180);
  assert.deepEqual(resolveMessageTrackLayout(80), { trackW: 80, offsetX: 0 });
  assert.deepEqual(resolveMessageTrackLayout(180), { trackW: 180, offsetX: 0 });
  assert.deepEqual(resolveMessageTrackLayout(200), { trackW: 180, offsetX: 10 });
  assert.deepEqual(resolveMessageTrackLayout(240), { trackW: 180, offsetX: 30 });
  assert.deepEqual(resolveMessageTrackLayout(241), { trackW: 180, offsetX: 30 });
});

test("resolveMessageBubbleBodyWidth follows typographic clamp up to 100 cols across narrow, medium and wide viewports", () => {
  assert.equal(MESSAGE_BUBBLE_MIN_COMFORT_COLS, 64);
  assert.equal(MESSAGE_BUBBLE_WIDTH_RATIO, 0.7);
  assert.equal(MESSAGE_BUBBLE_MAX_COLS, 100);

  // Narrow mobile viewport: left uses available width, right keeps a small leading gap
  assert.equal(resolveMessageBubbleBodyWidth(42, { alignRight: false }), 37);
  assert.equal(resolveMessageBubbleBodyWidth(42, { alignRight: true }), 32);

  // Narrow split pane
  assert.equal(resolveMessageBubbleBodyWidth(55, { alignRight: false }), 50);
  assert.equal(resolveMessageBubbleBodyWidth(55, { alignRight: true }), 43);

  // Compact split pane: respects 64-col readability floor
  assert.equal(resolveMessageBubbleBodyWidth(80, { alignRight: false }), 64);
  assert.equal(resolveMessageBubbleBodyWidth(80, { alignRight: true }), 64);

  // Medium viewports: symmetric 70% cap
  assert.equal(resolveMessageBubbleBodyWidth(100, { alignRight: false }), 70);
  assert.equal(resolveMessageBubbleBodyWidth(100, { alignRight: true }), 70);
  assert.equal(resolveMessageBubbleBodyWidth(120, { alignRight: false }), 84);
  assert.equal(resolveMessageBubbleBodyWidth(120, { alignRight: true }), 84);
  assert.equal(resolveMessageBubbleBodyWidth(140, { alignRight: false }), 98);
  assert.equal(resolveMessageBubbleBodyWidth(140, { alignRight: true }), 98);

  // Wide & ultrawide viewports: capped at 100 cols
  assert.equal(resolveMessageBubbleBodyWidth(143, { alignRight: false }), 100);
  assert.equal(resolveMessageBubbleBodyWidth(143, { alignRight: true }), 100);
  assert.equal(resolveMessageBubbleBodyWidth(180, { alignRight: false }), 100);
  assert.equal(resolveMessageBubbleBodyWidth(180, { alignRight: true }), 100);
  assert.equal(resolveMessageBubbleBodyWidth(240, { alignRight: false }), 100);
  assert.equal(resolveMessageBubbleBodyWidth(240, { alignRight: true }), 100);

  // Monotonically non-decreasing with innerW
  let prevLeft = 0;
  let prevRight = 0;
  for (let w = 24; w <= 260; w++) {
    const lw = resolveMessageBubbleBodyWidth(w, { alignRight: false });
    const rw = resolveMessageBubbleBodyWidth(w, { alignRight: true });
    assert.ok(lw >= prevLeft, `left width decreased at innerW=${w}: ${lw} < ${prevLeft}`);
    assert.ok(rw >= prevRight, `right width decreased at innerW=${w}: ${rw} < ${prevRight}`);
    assert.ok(lw <= MESSAGE_BUBBLE_MAX_COLS);
    assert.ok(rw <= MESSAGE_BUBBLE_MAX_COLS);
    prevLeft = lw;
    prevRight = rw;
  }
});

test("buildMessageItems constrains bubbles to 100 cols and centers both sides as a 180-col track without mutating cache", () => {
  const longText = Array.from({ length: 50 }, (_, i) => `слово${i}`).join(" ");
  const longCode = "const longLine = " + JSON.stringify("x".repeat(150)) + ";";

  // Reuse the same message objects across resizes to verify wholeMessageCache stays unmutated
  const sharedMessages = [
    { entryId: "u1", num: 1, role: "user", kind: "chat", text: longText, timestamp: 1000 },
    {
      entryId: "a1",
      num: 2,
      role: "assistant",
      kind: "chat",
      text: `${longText}\n\n\`\`\`js\n${longCode}\n\`\`\``,
      tools: ["read_file", "edit_file", "run_command", "search_web", "mcp_pc_list", "mcp_pc_read", "mcp_pc_edit", "mcp_pc_exec"],
      timestamp: 2000,
    },
  ];
  const state = {
    activeKey: "v3:codex:owner:bw1",
    loadingHistory: false,
    loadingSessions: false,
    messages: sharedMessages,
    queuedTurns: [],
    streamingRunId: null,
    streamingText: "",
    streamingStatus: "",
    streamingSteps: [],
    activeTools: [],
    animFrame: 0,
    me: { owner: "owner", username: "testuser" },
    snapshotMode: false,
    messageBodyExpansion: new Map(),
  };
  const ctx = {
    state,
    draw: () => {},
    showNotice: () => {},
    getNative: () => null,
    activeSession: () => ({
      key: state.activeKey,
      source: "codex",
      capabilities: { fork: true, rewind: true },
      workspace: { mode: "none" },
    }),
    isSelfChatActive: () => false,
    getQueueForSession: () => [],
    forwardMessageToSelfChat: () => {},
    copyMessageRefLink: () => {},
    speechPlayer: { key: null, start: () => {} },
  };

  for (const [innerW, expectedW, expectedOffset] of [
    [100, 70, 0],
    [180, 100, 0],
    [220, 100, 20],
    [240, 100, 30],
    [180, 100, 0],
  ]) {
    const built = buildMessageItems(ctx, innerW, 60);
    const trackW = Math.min(innerW, MESSAGE_TRACK_MAX_COLS);
    const leftRailX = expectedOffset + 1;
    const rightRailX = expectedOffset + (trackW - 2);

    // Check left header and right rail positions stay locked to the centered 180-col track
    const assistantHeader = built.items.find((it) => it.id === "mh-1");
    assert.equal(assistantHeader?.x, leftRailX, `assistant header x at innerW=${innerW}`);
    const userRightRail = built.items.find((it) => typeof it.id === "string" && it.id.startsWith("mrr-0-"));
    assert.equal(userRightRail?.x, rightRailX - 1, `user right rail x at innerW=${innerW}`);
    assert.equal(rightRailX - leftRailX, trackW - 3, `track span fixed at innerW=${innerW}`);

    // User message (idx=0, right-aligned)
    const userBodyItems = built.items.filter(
      (it) => typeof it.id === "string" && it.id.startsWith("m0-") && it.type === "rich"
    );
    assert.ok(userBodyItems.length > 1, `expected wrapped user lines at innerW=${innerW}`);
    for (const it of userBodyItems) {
      const len = it.runs.reduce((s, r) => s + String(r.text || "").length, 0);
      assert.ok(len <= expectedW, `user line width ${len} > ${expectedW} at innerW=${innerW}`);
      assert.ok(it.x >= rightRailX - 1 - expectedW, `user line x=${it.x} too far left at innerW=${innerW}`);
    }

    // Assistant message (idx=1, left-aligned)
    const assistantRichItems = built.items.filter(
      (it) => typeof it.id === "string" && it.id.startsWith("m1-") && it.type === "rich"
    );
    assert.ok(assistantRichItems.length > 2, `expected wrapped assistant lines at innerW=${innerW}`);
    for (const it of assistantRichItems) {
      const len = it.runs.reduce((s, r) => s + String(r.text || "").length, 0);
      assert.ok(len <= expectedW, `assistant line width ${len} > ${expectedW} at innerW=${innerW}`);
      assert.equal(it.x, leftRailX + 2, `assistant body x aligned to centered rail at innerW=${innerW}`);
      assert.ok(it.x + len <= leftRailX + 2 + expectedW);
    }

    // Selection regions also shift cleanly with trackOffsetX
    const userSel = built.items.find((it) => it.id === "msel-0");
    const assistantSel = built.items.find((it) => it.id === "msel-1");
    assert.equal(userSel?.railX, rightRailX, `user selection railX at innerW=${innerW}`);
    assert.equal(assistantSel?.railX, leftRailX, `assistant selection railX at innerW=${innerW}`);
    assert.ok(assistantSel?.rows?.every((r) => r.startX >= leftRailX + 2), `assistant selection rows shifted at innerW=${innerW}`);
    assert.ok(userSel?.rows?.every((r) => r.endX <= rightRailX - 1 && r.startX >= rightRailX - 1 - expectedW), `user selection rows shifted at innerW=${innerW}`);

    // Tools meta above assistant bubble also shifts & respects expectedW
    const toolItems = built.items.filter((it) => typeof it.id === "string" && it.id.startsWith("mt-1-"));
    assert.ok(toolItems.length >= 1);
    for (const it of toolItems) {
      assert.equal(it.x, leftRailX + 1);
      assert.ok(it.width <= expectedW);
    }
  }
});

test("formatToolsSummary collapses bash commands and groups pc:* tools, and buildMessageItems omits inline exec rows above bubble", () => {
  assert.equal(
    formatToolsSummary([
      "bash: ls -la /repo",
      "bash: rg -n foo bar",
      "run_command",
      "bash",
      "pc:read",
      "pc:exec",
      "amadeus-pc:edit",
      "mcp_pc_search",
      "amadeus:send_to_chat",
    ]),
    "pc: read, exec, edit, search · bash, amadeus:send to chat"
  );

  const state = {
    activeKey: "v3:codex:owner:tools1",
    loadingHistory: false,
    loadingSessions: false,
    messages: [
      {
        entryId: "a1",
        num: 1,
        role: "assistant",
        kind: "chat",
        text: "готово",
        tools: ["bash: ls -la", "bash: git status", "pc:exec", "pc:read"],
        execs: [
          { cmd: "ls -la", exitCode: 0, output: "ok" },
          { cmd: "git status", exitCode: 0, output: "clean" },
        ],
        timestamp: 2000,
      },
    ],
    queuedTurns: [],
    streamingRunId: null,
    streamingText: "",
    streamingStatus: "",
    streamingSteps: [],
    activeTools: [],
    animFrame: 0,
    me: { owner: "owner", username: "testuser" },
    snapshotMode: false,
    messageBodyExpansion: new Map(),
  };
  const ctx = {
    state,
    draw: () => {},
    showNotice: () => {},
    getNative: () => null,
    activeSession: () => ({
      key: state.activeKey,
      source: "codex",
      capabilities: { fork: true, rewind: true },
      workspace: { mode: "none" },
    }),
    isSelfChatActive: () => false,
    getQueueForSession: () => [],
    forwardMessageToSelfChat: () => {},
    copyMessageRefLink: () => {},
    speechPlayer: { key: null, start: () => {} },
  };

  const built = buildMessageItems(ctx, 100, 40);
  const toolItems = built.items.filter((it) => typeof it.id === "string" && it.id.startsWith("mt-0-"));
  assert.equal(toolItems.length, 1);
  assert.equal(toolItems[0].text, "pc: exec, read · bash");

  const inlineExecRows = built.items.filter(
    (it) => typeof it.id === "string" && (it.id.startsWith("mex-0-") || it.id === "mex-more-0")
  );
  assert.equal(inlineExecRows.length, 0);

  const execModalBtn = built.items.find((it) => it.id === "mexb-0");
  assert.equal(execModalBtn?.text, "[команды: 2]");
});

