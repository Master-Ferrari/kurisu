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
  SYSTEM_MESSAGE_MAX_COLS,
  SYSTEM_MESSAGE_WIDTH_RATIO,
  resolveMessageBubbleBodyWidth,
  resolveMessageTrackLayout,
  resolveSystemMessageMaxWidth,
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

test("resolveSystemMessageMaxWidth stays strictly narrower than regular bubbles and monotonically grows to cap", () => {
  assert.equal(SYSTEM_MESSAGE_WIDTH_RATIO, 0.72);
  assert.equal(SYSTEM_MESSAGE_MAX_COLS, 64);

  let prev = 0;
  for (let w = 20; w <= 260; w++) {
    const sysW = resolveSystemMessageMaxWidth(w);
    const { trackW } = resolveMessageTrackLayout(w);
    const normalFrameW = resolveMessageBubbleBodyWidth(trackW, { alignRight: false }) + 2;
    assert.ok(sysW >= 18, `system card too narrow at w=${w}: ${sysW}`);
    assert.ok(sysW <= trackW - 2, `system card exceeds track at w=${w}: ${sysW} > ${trackW - 2}`);
    assert.ok(sysW <= SYSTEM_MESSAGE_MAX_COLS, `system card exceeds cap at w=${w}: ${sysW}`);
    if (normalFrameW > 24) {
      assert.ok(sysW < normalFrameW, `system card must be narrower than regular bubble at w=${w}: ${sysW} >= ${normalFrameW}`);
    }
    assert.ok(sysW >= prev, `system card max width decreased at w=${w}: ${sysW} < ${prev}`);
    prev = sysW;
  }
  assert.equal(resolveSystemMessageMaxWidth(180), SYSTEM_MESSAGE_MAX_COLS);
  assert.equal(resolveSystemMessageMaxWidth(240), SYSTEM_MESSAGE_MAX_COLS);
});

test("buildMessageItems renders all system cards centered with full frame, shrink-to-fit width, wrap at max, and buttons in bottom border", () => {
  const innerW = 90;
  const maxSysW = resolveSystemMessageMaxWidth(innerW);
  const longNote = "очень длинное описание системного сообщения которое должно упереться в максимальную ширину карточки и аккуратно перенестись на новые строки без выхода за границы";
  const detached = [];
  let cfgOpened = false;
  let cancelCalled = false;

  const state = {
    activeKey: "v3:codex:owner:sys-cards",
    loadingHistory: false,
    loadingSessions: false,
    messages: [
      { entryId: "c-short", role: "system", kind: "compaction", text: "сжато: 50k → 12k", timestamp: 1000 },
      { entryId: "c-long", role: "system", kind: "compaction", text: longNote, timestamp: 1100 },
      { entryId: "qa1", num: 1, role: "user", kind: "question_answer", text: "какая тема?\n— тёмная", timestamp: 1200 },
      { entryId: "mcp1", num: 2, role: "user", kind: "mcp_decision", text: "browser · разрешено", timestamp: 1300 },
      { entryId: "tr1", role: "system", kind: "transfer", text: "переезд: nd5 · codex → nd5 · claude", timestamp: 1400 },
    ],
    queuedTurns: [],
    pendingEvents: [
      {
        id: "ev1",
        recurring: true,
        enabled: true,
        scheduleText: "каждый день в 09:00",
        label: "утренняя сводка",
        nextFireAt: Date.now() + 7200_000,
        createdAt: 1500,
      },
    ],
    pendingWaits: [
      {
        id: "w-timer",
        kind: "timer",
        fireAt: Date.now() + 600_000,
        label: "проверить деплой",
        createdAt: 1600,
      },
      {
        id: "w-chat",
        kind: "chats",
        targets: [
          { title: "тесты", ref: "amadeus://chat/t1", done: true, status: "done" },
          { title: "сборка", ref: "amadeus://chat/t2", done: false, liveStatus: "думает…" },
        ],
        createdAt: 1700,
      },
      {
        id: "w-single",
        kind: "chats",
        targets: [{ title: "аудит", ref: "amadeus://chat/t3", done: false }],
        createdAt: 1800,
      },
    ],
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

  const built = buildMessageItems(
    {
      state,
      draw: () => {},
      showNotice: () => {},
      getNative: () => null,
      activeSession: () => ({
        key: state.activeKey,
        source: "codex",
        capabilities: { fork: true, rewind: true },
        workspace: { mode: "none" },
        pendingTransfer: { fromNodeId: "nd5", fromEngine: "codex", noticeEntryId: "tr1" },
      }),
      isSelfChatActive: () => false,
      getQueueForSession: () => [],
      cancelWait: (...args) => detached.push(args),
      openEventConfigModal: () => { cfgOpened = true; },
      cancelTransferDialog: () => { cancelCalled = true; },
      openChatRef: () => {},
      forwardMessageToSelfChat: () => {},
      copyMessageRefLink: () => {},
      speechPlayer: { key: null, start: () => {} },
    },
    innerW,
    40
  );

  // 1. Short compaction shrinks tightly to content and centers
  const shortTop = built.items.find((it) => it.id === "compact-0-top");
  const shortBot = built.items.find((it) => it.id === "compact-0-bot");
  const shortBody = built.items.find((it) => it.id === "compact-0-0");
  const shortLeftWall = built.items.find((it) => it.id === "compact-0-lr-0");
  const shortRightWall = built.items.find((it) => it.id === "compact-0-rr-0");
  assert.ok(shortTop && shortBot && shortBody && shortLeftWall && shortRightWall);
  assert.equal(shortTop.width, 20, "short compaction card must shrink to content + 4");
  assert.equal(shortTop.x, Math.floor((innerW - shortTop.width) / 2));
  assert.equal(shortBot.x, shortTop.x);
  assert.equal(shortBot.width, shortTop.width);
  assert.equal(shortLeftWall.text, "│ ");
  assert.equal(shortLeftWall.x, shortTop.x);
  assert.equal(shortRightWall.text, " │");
  assert.equal(shortRightWall.x, shortTop.x + shortTop.width - 2);
  assert.equal(shortBody.x, shortTop.x + 2, "content stays left-aligned inside frame");

  // 2. Long compaction caps at resolveSystemMessageMaxWidth and wraps onto multiple lines
  const longTop = built.items.find((it) => it.id === "compact-1-top");
  const longLines = built.items.filter((it) => typeof it.id === "string" && /^compact-1-\d+$/.test(it.id));
  assert.ok(longTop && longTop.width <= maxSysW);
  assert.ok(longTop.width > shortTop.width);
  assert.ok(longLines.length >= 3, `expected wrapped lines for long compaction, got ${longLines.length}`);
  for (const ln of longLines) {
    assert.equal(ln.x, longTop.x + 2);
    assert.ok(ln.x + ln.width <= longTop.x + longTop.width - 2);
  }

  // 3. question_answer and mcp_decision share the same full centered frame with [···] in bottom border (no spaces around buttons)
  const qaTop = built.items.find((it) => it.id === "mh-2");
  const qaMenu = built.items.find((it) => it.id === "mact-2");
  const qaBotL = built.items.find((it) => it.id === "mf-2-l");
  const qaBotR = built.items.find((it) => it.id === "mf-2-r");
  assert.ok(qaTop && qaMenu && qaBotL && qaBotR);
  assert.ok(qaTop.text.includes("─ вопрос ─"), "title in top frame must keep spaces around text");
  assert.equal(qaTop.x, Math.floor((innerW - qaTop.width) / 2));
  assert.equal(qaMenu.y, qaBotL.y);
  assert.equal(qaMenu.y, qaBotR.y);
  assert.equal(qaBotL.x, qaTop.x);
  assert.equal(qaBotR.x + qaBotR.width, qaTop.x + qaTop.width);
  assert.ok(!qaBotL.text.endsWith(" ") && !qaBotR.text.startsWith(" "), "buttons in bottom frame must not have spaces around them");
  assert.equal(qaBotL.x + qaBotL.width, qaMenu.x);
  assert.equal(qaMenu.x + qaMenu.width, qaBotR.x);

  const mcpTop = built.items.find((it) => it.id === "mh-3");
  assert.ok(mcpTop && mcpTop.width < maxSysW && mcpTop.text.includes(" доступ к мсп "));

  // 4. Event card has [настроить] centered in bottom border without padding spaces
  const evTop = built.items.find((it) => it.id === "ev-5-top");
  const evBtn = built.items.find((it) => it.id === "ev-5-cfg");
  const evBotL = built.items.find((it) => it.id === "ev-5-bot-l");
  const evBotR = built.items.find((it) => it.id === "ev-5-bot-r");
  assert.ok(evTop && evBtn && evBotL && evBotR);
  assert.equal(evBtn.y, evBotL.y);
  assert.equal(evBtn.y, evBotR.y);
  assert.equal(evBotL.x, evTop.x);
  assert.equal(evBotR.x + evBotR.width, evTop.x + evTop.width);
  assert.ok(!evBotL.text.endsWith(" ") && !evBotR.text.startsWith(" "));
  assert.equal(evBotL.x + evBotL.width, evBtn.x);
  assert.equal(evBtn.x + evBtn.width, evBotR.x);
  evBtn.onActivate();
  assert.equal(cfgOpened, true);

  // 5. Wait cards (timer & chat) shrink and center with full frame
  const timerTop = built.items.find((it) => it.id === "wait-6-top");
  const timerBot = built.items.find((it) => it.id === "wait-6-bot");
  assert.ok(timerTop && timerBot && timerTop.width < maxSysW && timerTop.x === Math.floor((innerW - timerTop.width) / 2));
  assert.equal(timerBot.text, "╰" + "─".repeat(timerBot.width - 2) + "╯");

  assert.ok(!built.items.some((it) => it.id === "wait-6-detach"));
  for (const [idx, text] of [[7, "(отвязать все)"], [8, "(отвязать)"]]) {
    const button = built.items.find((it) => it.id === `wait-${idx}-detach`);
    const left = built.items.find((it) => it.id === `wait-${idx}-bot-l`);
    const right = built.items.find((it) => it.id === `wait-${idx}-bot-r`);
    assert.equal(button.text, text);
    assert.equal(button.y, left.y);
    assert.equal(button.x, left.x + left.width);
    assert.equal(button.x + button.width, right.x);
    button.onActivate();
  }
  assert.deepEqual(detached, [[state.activeKey, "w-chat"], [state.activeKey, "w-single"]]);
  const chatWaitTop = built.items.find((it) => it.id === "wait-7-top");
  assert.ok(chatWaitTop && chatWaitTop.text.includes(" ожидание · 1/2 ") && chatWaitTop.x === Math.floor((innerW - chatWaitTop.width) / 2));

  // 6. Transfer card is last in messages, so when pendingEvents/pendingWaits are absent, [отмена] appears in bottom border without spaces
  const builtTransferOnly = buildMessageItems(
    {
      state: { ...state, pendingEvents: [], pendingWaits: [] },
      draw: () => {},
      showNotice: () => {},
      getNative: () => null,
      activeSession: () => ({
        key: state.activeKey,
        source: "codex",
        capabilities: {},
        pendingTransfer: { fromNodeId: "nd5", fromEngine: "codex", noticeEntryId: "tr1" },
      }),
      isSelfChatActive: () => false,
      getQueueForSession: () => [],
      cancelTransferDialog: () => { cancelCalled = true; },
      forwardMessageToSelfChat: () => {},
      copyMessageRefLink: () => {},
      speechPlayer: { key: null, start: () => {} },
    },
    innerW,
    40
  );
  const trBtn = builtTransferOnly.items.find((it) => it.id === "transfer-cancel-4");
  const trBotL = builtTransferOnly.items.find((it) => it.id === "compact-4-bot-l");
  const trBotR = builtTransferOnly.items.find((it) => it.id === "compact-4-bot-r");
  assert.ok(trBtn && trBotL && trBotR && trBtn.y === trBotL.y && trBtn.y === trBotR.y);
  assert.ok(!trBotL.text.endsWith(" ") && !trBotR.text.startsWith(" "));
  assert.equal(trBotL.x + trBotL.width, trBtn.x);
  assert.equal(trBtn.x + trBtn.width, trBotR.x);
  trBtn.onActivate();
  assert.equal(cancelCalled, true);
});


