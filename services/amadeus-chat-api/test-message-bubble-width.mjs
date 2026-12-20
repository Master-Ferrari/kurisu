import assert from "node:assert/strict";
import module from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  MESSAGE_BUBBLE_MAX_COLS,
  MESSAGE_BUBBLE_MIN_COMFORT_COLS,
  MESSAGE_BUBBLE_WIDTH_RATIO,
  resolveMessageBubbleBodyWidth,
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
const { buildMessageItems } = await import("./public/modules/messages.js");

test("resolveMessageBubbleBodyWidth follows typographic clamp across narrow, medium and wide viewports", () => {
  assert.equal(MESSAGE_BUBBLE_MIN_COMFORT_COLS, 64);
  assert.equal(MESSAGE_BUBBLE_WIDTH_RATIO, 0.7);
  assert.equal(MESSAGE_BUBBLE_MAX_COLS, 84);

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

  // Wide & ultrawide viewports: capped at typographic ceiling (84 cols => 60% at 140 cols)
  assert.equal(resolveMessageBubbleBodyWidth(140, { alignRight: false }), 84);
  assert.equal(resolveMessageBubbleBodyWidth(140, { alignRight: true }), 84);
  assert.equal(resolveMessageBubbleBodyWidth(200, { alignRight: false }), 84);
  assert.equal(resolveMessageBubbleBodyWidth(200, { alignRight: true }), 84);

  // Monotonically non-decreasing with innerW
  let prevLeft = 0;
  let prevRight = 0;
  for (let w = 24; w <= 240; w++) {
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

test("buildMessageItems constrains both assistant and user bubble text and code blocks to the resolved max width", () => {
  const longText = Array.from({ length: 40 }, (_, i) => `слово${i}`).join(" ");
  const longCode = "const longLine = " + JSON.stringify("x".repeat(130)) + ";";

  const makeBuilt = (innerW) => {
    const state = {
      activeKey: "v3:codex:owner:bw1",
      loadingHistory: false,
      loadingSessions: false,
      messages: [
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
    return buildMessageItems(
      {
        state,
        draw: () => {},
        showNotice: () => {},
        getNative: () => null,
        activeSession: () => ({
          key: state.activeKey,
          source: "openclaw",
          capabilities: { fork: true, rewind: true },
          workspace: { mode: "none" },
        }),
        isSelfChatActive: () => false,
        getQueueForSession: () => [],
        forwardMessageToSelfChat: () => {},
        copyMessageRefLink: () => {},
        speechPlayer: { key: null, start: () => {} },
      },
      innerW,
      60
    );
  };

  for (const [innerW, expectedW] of [[100, 70], [180, 84]]) {
    const built = makeBuilt(innerW);
    const rightRailX = innerW - 2;

    // User message (idx=0, right-aligned): body lines stay within expectedW to the left of rightRailX
    const userBodyItems = built.items.filter(
      (it) => typeof it.id === "string" && it.id.startsWith("m0-") && it.type === "rich"
    );
    assert.ok(userBodyItems.length > 1, `expected wrapped user lines at innerW=${innerW}`);
    for (const it of userBodyItems) {
      const len = it.runs.reduce((s, r) => s + String(r.text || "").length, 0);
      assert.ok(len <= expectedW, `user line width ${len} > ${expectedW} at innerW=${innerW}`);
      assert.ok(it.x >= rightRailX - 1 - expectedW, `user line x=${it.x} too far left at innerW=${innerW}`);
    }

    // Assistant message (idx=1, left-aligned): body & code lines stay within expectedW
    const assistantRichItems = built.items.filter(
      (it) => typeof it.id === "string" && it.id.startsWith("m1-") && it.type === "rich"
    );
    assert.ok(assistantRichItems.length > 2, `expected wrapped assistant lines at innerW=${innerW}`);
    for (const it of assistantRichItems) {
      const len = it.runs.reduce((s, r) => s + String(r.text || "").length, 0);
      assert.ok(len <= expectedW, `assistant line width ${len} > ${expectedW} at innerW=${innerW}`);
      assert.ok(it.x + len <= 3 + expectedW, `assistant line right edge ${it.x + len} > ${3 + expectedW}`);
    }

    // Tools meta above assistant bubble also respects expectedW
    const toolItems = built.items.filter((it) => typeof it.id === "string" && it.id.startsWith("mt-1-"));
    assert.ok(toolItems.length >= 1);
    for (const it of toolItems) {
      assert.ok(it.width <= expectedW, `tools meta width ${it.width} > ${expectedW}`);
    }
  }
});
