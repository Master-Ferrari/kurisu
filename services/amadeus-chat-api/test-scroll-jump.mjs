import assert from "node:assert/strict";
import test from "node:test";

import {
  SCROLL_JUMP_FORGET_ROWS,
  SCROLL_JUMP_MAX_CONTINUOUS_ROWS,
  SCROLL_JUMP_MAX_DURATION_MS,
  SCROLL_JUMP_MIN_DURATION_MS,
  buildChatScrollButtonItem,
  createScrollJumpController,
  planScrollJump,
  sampleScrollJump,
} from "./public/modules/scroll-jump.js";

test("buildChatScrollButtonItem renders in bottom-right frame and folds to arrows when space is tight", () => {
  assert.equal(buildChatScrollButtonItem({ mode: "hidden", boxWidth: 80, bottomY: 20 }), null);

  const wideDown = buildChatScrollButtonItem({ mode: "down", boxX: 0, boxWidth: 80, bottomY: 25 });
  assert.equal(wideDown.id, "btn-chat-scroll-jump");
  assert.equal(wideDown.text, "[▾ вниз]");
  assert.equal(wideDown.width, 8);
  assert.equal(wideDown.x, 70);
  assert.equal(wideDown.y, 25);

  const wideBack = buildChatScrollButtonItem({ mode: "back", boxX: 0, boxWidth: 80, bottomY: 25 });
  assert.equal(wideBack.text, "[▴ обратно]");
  assert.equal(wideBack.width, 11);
  assert.equal(wideBack.x, 67);

  // At width 24: "[▾ вниз]" (8 + 14 = 22) still fits, "[▴ обратно]" (11 + 14 = 25) folds to "[▴]"
  const midDown = buildChatScrollButtonItem({ mode: "down", boxX: 0, boxWidth: 24, bottomY: 20 });
  const midBack = buildChatScrollButtonItem({ mode: "back", boxX: 0, boxWidth: 24, bottomY: 20 });
  assert.equal(midDown.text, "[▾ вниз]");
  assert.equal(midBack.text, "[▴]");
  assert.equal(midBack.x, 19);

  // At minimum pane width 18: both fold to compact arrows
  const tightDown = buildChatScrollButtonItem({ mode: "down", boxX: 0, boxWidth: 18, bottomY: 20 });
  const tightBack = buildChatScrollButtonItem({ mode: "back", boxX: 0, boxWidth: 18, bottomY: 20 });
  assert.equal(tightDown.text, "[▾]");
  assert.equal(tightDown.x, 13);
  assert.equal(tightBack.text, "[▴]");
  assert.equal(tightBack.x, 13);
});

test("planScrollJump and sampleScrollJump cap duration and jump across the middle when distance exceeds cap", () => {
  const ch = 14;

  // Short distance: no jump, smooth continuous ease-in-out
  const shortPlan = planScrollJump({ fromPx: 0, toPx: 20 * ch, cellHeight: ch });
  assert.equal(shortPlan.hasJump, false);
  assert.ok(shortPlan.durationMs >= SCROLL_JUMP_MIN_DURATION_MS && shortPlan.durationMs <= SCROLL_JUMP_MAX_DURATION_MS);
  const beforeMid = sampleScrollJump(shortPlan, 0.499);
  const afterMid = sampleScrollJump(shortPlan, 0.501);
  assert.ok(Math.abs(afterMid - beforeMid) < ch, "short scroll must be continuous across midpoint");
  assert.equal(sampleScrollJump(shortPlan, 0), 0);
  assert.equal(sampleScrollJump(shortPlan, 1), 20 * ch);

  // Long distance downward: hits duration cap and jumps in the middle
  const longPlan = planScrollJump({ fromPx: 10 * ch, toPx: 510 * ch, cellHeight: ch });
  assert.equal(longPlan.hasJump, true);
  assert.equal(longPlan.durationMs, SCROLL_JUMP_MAX_DURATION_MS);
  assert.equal(longPlan.jumpRows, 500 - SCROLL_JUMP_MAX_CONTINUOUS_ROWS);
  const halfRows = SCROLL_JUMP_MAX_CONTINUOUS_ROWS / 2;
  const preJumpRow = sampleScrollJump(longPlan, 0.4999) / ch;
  const postJumpRow = sampleScrollJump(longPlan, 0.5) / ch;
  assert.ok(Math.abs(preJumpRow - (10 + halfRows)) < 0.2, `expected pre-jump near ${10 + halfRows}, got ${preJumpRow}`);
  assert.ok(Math.abs(postJumpRow - (510 - halfRows)) < 0.2, `expected post-jump near ${510 - halfRows}, got ${postJumpRow}`);
  assert.ok(postJumpRow - preJumpRow > 400, "expected a mid-journey jump across excess rows");
  assert.equal(sampleScrollJump(longPlan, 1), 510 * ch);

  // Live target growth during downward scroll lands cleanly on updated bottom
  assert.equal(sampleScrollJump(longPlan, 1, 560 * ch), 560 * ch);

  // Long distance upward (return): symmetric jump upward in the middle
  const backPlan = planScrollJump({ fromPx: 510 * ch, toPx: 10 * ch, cellHeight: ch });
  assert.equal(backPlan.hasJump, true);
  assert.equal(backPlan.durationMs, SCROLL_JUMP_MAX_DURATION_MS);
  const preBackRow = sampleScrollJump(backPlan, 0.4999) / ch;
  const postBackRow = sampleScrollJump(backPlan, 0.5) / ch;
  assert.ok(Math.abs(preBackRow - (510 - halfRows)) < 0.2);
  assert.ok(Math.abs(postBackRow - (10 + halfRows)) < 0.2);
  assert.equal(sampleScrollJump(backPlan, 1), 10 * ch);
});

test("createScrollJumpController handles down -> back, >10-row forget rule, user interruption and session switch", () => {
  const ch = 14;
  let sessionKey = "v3:codex:owner:s1";
  let topPx = 500 * ch;
  let maxPx = 500 * ch;
  let nowMs = 1000;
  let changes = 0;
  let nextRaf = 1;
  const rafs = new Map();

  const getMetrics = () => ({
    cellHeight: ch,
    topPx,
    maxPx,
    topRow: topPx / ch,
    maxRow: maxPx / ch,
    remainingRows: Math.max(0, (maxPx - topPx) / ch),
  });

  const ctrl = createScrollJumpController({
    getSessionKey: () => sessionKey,
    isChatActive: () => true,
    getMetrics,
    setScrollTopPx: (px) => {
      topPx = Math.max(0, Math.min(maxPx, px));
      ctrl.onScroll(getMetrics());
    },
    onChange: () => {
      changes++;
    },
    now: () => nowMs,
    requestFrame: (fn) => {
      const id = nextRaf++;
      rafs.set(id, fn);
      return id;
    },
    cancelFrame: (id) => {
      rafs.delete(id);
    },
  });

  const stepFrame = (advanceMs) => {
    nowMs += advanceMs;
    const batch = [...rafs.entries()];
    rafs.clear();
    for (const [, fn] of batch) fn(nowMs);
  };

  // Start at bottom -> hidden
  ctrl.onScroll(getMetrics());
  assert.equal(ctrl.mode, "hidden");
  assert.equal(changes, 0);

  // User scrolls up to row 100 -> mode becomes 'down' with a single redraw
  topPx = 100 * ch;
  ctrl.onScroll(getMetrics());
  assert.equal(ctrl.mode, "down");
  assert.equal(changes, 1);

  // Further manual scrolling up does not trigger redundant redraws
  topPx = 80 * ch;
  ctrl.onScroll(getMetrics());
  assert.equal(ctrl.mode, "down");
  assert.equal(changes, 1);

  // Click "(▾ вниз)" from row 80 -> animates with jump and switches to "(▴ обратно)" only after finishing
  assert.equal(ctrl.activate(), true);
  assert.equal(ctrl.mode, "down");
  stepFrame(200);
  assert.equal(ctrl.mode, "down", "button stays down while scrolling");
  assert.ok(topPx > 80 * ch && topPx < 120 * ch, "first half accelerates from origin");
  stepFrame(100); // elapsed = 300ms (t = 0.6, past midpoint jump)
  assert.equal(ctrl.mode, "down");
  assert.ok(topPx > 460 * ch && topPx < 500 * ch, "jumped past middle into deceleration zone");
  stepFrame(250); // elapsed = 550ms >= 500ms -> complete
  assert.equal(topPx, 500 * ch);
  assert.equal(ctrl.mode, "back");
  assert.equal(ctrl.state.returnRow, 80);

  // User scrolls up by exactly 10 rows -> still remembers returnRow & stays 'back'
  topPx = (500 - SCROLL_JUMP_FORGET_ROWS) * ch;
  ctrl.onScroll(getMetrics());
  assert.equal(ctrl.mode, "back");
  assert.equal(ctrl.state.returnRow, 80);

  // Clicking "(▴ обратно)" scrolls smoothly back to row 80 and then shows 'down' again
  assert.equal(ctrl.activate(), true);
  assert.equal(ctrl.mode, "back");
  stepFrame(250);
  assert.equal(ctrl.mode, "back");
  stepFrame(300);
  assert.equal(topPx, 80 * ch);
  assert.equal(ctrl.state.returnRow, null);
  assert.equal(ctrl.mode, "down");

  // Jump down again -> complete -> user scrolls up MORE than 10 rows (11 rows) -> forgets returnRow
  assert.equal(ctrl.activate(), true);
  stepFrame(550);
  assert.equal(ctrl.mode, "back");
  assert.equal(ctrl.state.returnRow, 80);

  topPx = (500 - (SCROLL_JUMP_FORGET_ROWS + 1)) * ch;
  ctrl.onScroll(getMetrics());
  assert.equal(ctrl.state.returnRow, null);
  assert.equal(ctrl.mode, "down");

  // Scrolling manually back to bottom now hides the button (since old position was forgotten)
  topPx = 500 * ch;
  ctrl.onScroll(getMetrics());
  assert.equal(ctrl.mode, "hidden");

  // Manual user scroll mid-animation interrupts cleanly without leaving a stale returnRow
  topPx = 100 * ch;
  ctrl.onScroll(getMetrics());
  assert.equal(ctrl.activate(), true);
  stepFrame(150);
  ctrl.onUserInput();
  assert.equal(rafs.size, 0);
  assert.equal(ctrl.state.returnRow, null);
  assert.equal(ctrl.mode, "down");

  // Switching dialog resets state and cancels any pending animation
  assert.equal(ctrl.activate(), true);
  sessionKey = "v3:codex:owner:s2";
  ctrl.syncSession(sessionKey);
  assert.equal(rafs.size, 0);
  assert.equal(ctrl.state.returnRow, null);
  assert.equal(ctrl.mode, "hidden");

  // Smooth scrollToRow animates cleanly to arbitrary target row and invokes onDone on completion or user cancel
  topPx = 420 * ch;
  ctrl.onScroll(getMetrics());
  let doneCount = 0;
  assert.equal(ctrl.scrollToRow(40, { onDone: () => doneCount++ }), true);
  stepFrame(200);
  assert.ok(topPx < 420 * ch && topPx > 40 * ch, "animating smoothly toward target row");
  assert.equal(doneCount, 0);
  stepFrame(350);
  assert.equal(topPx, 40 * ch);
  assert.equal(doneCount, 1);

  let cancelDone = 0;
  assert.equal(ctrl.scrollToRow(300, { onDone: () => cancelDone++ }), true);
  stepFrame(100);
  ctrl.onUserInput();
  assert.equal(rafs.size, 0);
  assert.equal(cancelDone, 1, "onDone fires even when user interrupts smooth scroll");
});
