import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  computeNextFireAt,
  formatEventScheduleRu,
  normalizeEventSchedule,
} from "./public/modules/event-schedule.js";
import {
  buildEventConfigModal,
  createEventConfigModalState,
} from "./public/modules/events-modal.js";
import { PALETTE } from "./public/modules/constants.js";
import { createChatApiServer } from "./server.mjs";

const ADMIN_OWNER = "332387588";
const INTERNAL_KEY = "e".repeat(48);

function makeOpenClawConfig() {
  return {
    channels: { telegram: { accounts: { default: { botToken: "" } } } },
    agents: { defaults: { model: { primary: "openai/gpt-6.2-astra" } } },
  };
}

function apiCall(port, method, reqPath, { owner = ADMIN_OWNER, body = null, headers = {} } = {}) {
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
          ...headers,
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

function makeMcpClient(spec) {
  const proc = spawn(spec.command, spec.args, {
    env: { ...process.env, ...spec.envMap },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let outBuf = "";
  let nextId = 1;
  const pending = new Map();
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    outBuf += chunk;
    let nl;
    while ((nl = outBuf.indexOf("\n")) !== -1) {
      const line = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  return {
    proc,
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    async tool(name, args = {}) {
      const res = await this.request("tools/call", { name, arguments: args });
      return JSON.parse(res.result.content[0].text);
    },
    close() {
      proc.stdin.end();
      return new Promise((resolve) => proc.once("close", resolve));
    },
  };
}

async function until(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "timed out waiting for expected state");
    await new Promise((r) => setTimeout(r, 15));
  }
}

test("event-schedule: daily, weekly, monthly clamping, interval, timezone and Russian formatting", () => {
  // 2026-12-28 05:30 UTC = 08:30 Europe/Moscow -> daily 09:00 fires same day at 06:00 UTC
  const beforeNineMsk = Date.UTC(2026, 11, 28, 5, 30, 0);
  const daily = normalizeEventSchedule(
    { kind: "daily", time: "09:00", timezone: "Europe/Moscow" },
    { now: beforeNineMsk }
  );
  assert.equal(daily.ok, true);
  assert.equal(daily.recurring, true);
  assert.equal(computeNextFireAt(daily.schedule, beforeNineMsk), Date.UTC(2026, 11, 28, 6, 0, 0));
  assert.equal(formatEventScheduleRu(daily.schedule), "каждый день в 09:00");

  // After 09:00 MSK -> rolls to next day 09:00 MSK
  const afterNineMsk = Date.UTC(2026, 11, 28, 6, 0, 1);
  assert.equal(computeNextFireAt(daily.schedule, afterNineMsk), Date.UTC(2026, 11, 29, 6, 0, 0));

  // Weekly weekdays formatting & next weekday after Friday evening -> Monday 09:00 UTC
  const fridayEvening = Date.UTC(2026, 11, 25, 18, 0, 0); // Fri 2026-12-25
  const weekly = normalizeEventSchedule(
    { kind: "weekly", days: [5, 1, 2, 3, 4], time: "09:00", timezone: "UTC" },
    { now: fridayEvening }
  );
  assert.equal(weekly.ok, true);
  assert.deepEqual(weekly.schedule.days, [1, 2, 3, 4, 5]);
  assert.equal(formatEventScheduleRu(weekly.schedule), "по будням в 09:00");
  assert.equal(computeNextFireAt(weekly.schedule, fridayEvening), Date.UTC(2026, 11, 28, 9, 0, 0));

  // Monthly day 31 clamps to Feb 28 in non-leap year 2027 and Feb 29 in leap year 2028
  const feb2027 = Date.UTC(2027, 1, 1, 0, 0, 0);
  const monthly = normalizeEventSchedule(
    { kind: "monthly", dayOfMonth: 31, time: "10:30", timezone: "UTC" },
    { now: feb2027 }
  );
  assert.equal(monthly.ok, true);
  assert.equal(computeNextFireAt(monthly.schedule, feb2027), Date.UTC(2027, 1, 28, 10, 30, 0));
  assert.equal(computeNextFireAt(monthly.schedule, Date.UTC(2028, 1, 1, 0, 0, 0)), Date.UTC(2028, 1, 29, 10, 30, 0));
  assert.equal(formatEventScheduleRu(monthly.schedule), "31-го числа в 10:30");

  // Interval anchor alignment & Russian plurals
  const anchor = Date.UTC(2026, 11, 28, 10, 0, 0);
  const interval = normalizeEventSchedule(
    { kind: "interval", every: 2, unit: "hours", anchorAt: anchor, timezone: "UTC" },
    { now: anchor }
  );
  assert.equal(interval.ok, true);
  assert.equal(formatEventScheduleRu(interval.schedule), "каждые 2 часа");
  assert.equal(computeNextFireAt(interval.schedule, anchor + 60_000), anchor + 2 * 3_600_000);

  // Validation errors
  assert.equal(normalizeEventSchedule({ kind: "daily", time: "25:99" }).ok, false);
  assert.equal(normalizeEventSchedule({ kind: "weekly", days: [], time: "09:00" }).ok, false);
  assert.equal(normalizeEventSchedule({ kind: "daily", time: "09:00", timezone: "Mars/Olympus" }).ok, false);
  assert.equal(
    normalizeEventSchedule({ kind: "once", date: "2020-01-01", time: "09:00", timezone: "UTC" }, { now: beforeNineMsk }).ok,
    false
  );
});

test("chat events: max 1 recurring + unlimited one-shot, separate from timers, firing, UI update/delete, restart", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-chat-events-"));
  const userBase = path.join(tmp, "user-repos");
  fs.writeFileSync(path.join(tmp, "admin-users.json"), JSON.stringify({ [ADMIN_OWNER]: { agy: true } }));

  const wakeups = [];
  let mcpSpec = null;
  let busyGate = null;

  function makeServer() {
    const fakeCodex = {
      name: "codex",
      isAvailable: () => true,
      listModels: async () => [
        { id: "openai/gpt-6.2-astra", shortId: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai", engine: "codex", reasoning: true, thinkingOptions: ["medium"], isDefault: true },
      ],
      getRateLimits: async () => ({ ok: true, providers: [] }),
      runTurn: async ({ text, workspaceEnv }) => {
        if (workspaceEnv?.mcpAmadeus) mcpSpec = workspaceEnv.mcpAmadeus;
        if (text.includes("[Событие Amadeus: сработало")) {
          wakeups.push(text);
          return { status: "complete", text: "событие обработано", engineThreadId: "thr_ev", engineTurnId: "t_ev", tools: [], execs: [], diffs: [], generatedPaths: [] };
        }
        if (text.includes("HOLD_TURN")) {
          busyGate = Promise.withResolvers();
          await busyGate.promise;
          busyGate = null;
        }
        return { status: "complete", text: "ok", engineThreadId: "thr_ev", engineTurnId: "t_1", tools: [], execs: [], diffs: [], generatedPaths: [] };
      },
      abortTurn: async () => false,
      answerQuestion: async () => ({ ok: false }),
      forkSession: async () => ({ engineThreadId: "" }),
      rewindSession: async () => ({ ok: true }),
      shutdownAll: () => {},
    };

    return createChatApiServer({
      openclawConfig: makeOpenClawConfig(),
      openclawDir: tmp,
      dbPath: path.join(tmp, "amadeus.db"),
      adminMetaPath: path.join(tmp, "admin-users.json"),
      projectsPath: path.join(tmp, "projects.json"),
      internalKey: INTERNAL_KEY,
      vmOpts: { userBase },
      pilot: async () => ({ devices: [], bindings: [] }),
      codexEngine: fakeCodex,
      enableTelegramPoller: false,
    });
  }

  let sessionKey = "";
  const srv1 = makeServer();
  await new Promise((r) => srv1.server.listen(0, "127.0.0.1", r));
  const port1 = srv1.server.address().port;

  try {
    // Capture owner timezone from web header
    const created = await apiCall(port1, "POST", "/app/api/sessions", {
      body: { title: "Утренние события", engine: "codex", mirrorTelegram: false },
      headers: { "x-amadeus-timezone": "Europe/Moscow" },
    });
    sessionKey = created.data.session.key;

    // Seed thread to obtain MCP spec
    await apiCall(port1, "POST", "/app/api/sessions/send", {
      body: { sessionKey, message: "привет" },
    });
    await until(() => Boolean(mcpSpec) && !srv1.chatOrchestrator.getActiveRun(sessionKey));

    const mcp = makeMcpClient({
      ...mcpSpec,
      envMap: {
        ...mcpSpec.envMap,
        AMADEUS_LEGACY_TOKEN: srv1.pcWorkspaceProxy.mintToken({ owner: ADMIN_OWNER, sessionKey, purpose: "legacy-chat" }),
      },
    });
    try {
      await mcp.request("initialize", {});

      // 1. Default timezone remembered from client header
      const initialList = await mcp.tool("list_events");
      assert.equal(initialList.ok, true);
      assert.equal(initialList.defaultTimezone, "Europe/Moscow");
      assert.deepEqual(initialList.events, []);

      // 2. Create 1 recurring event ("каждое утро в 9:00")
      const rec1 = await mcp.tool("create_event", {
        recurring: true,
        schedule: { kind: "daily", time: "09:00" },
        prompt: "Сделай утреннюю сводку",
        label: "утренняя сводка",
      });
      assert.equal(rec1.ok, true);
      assert.equal(rec1.event.recurring, true);
      assert.equal(rec1.event.schedule.timezone, "Europe/Moscow");
      assert.equal(rec1.event.scheduleText, "каждый день в 09:00");

      // 3. Second recurring event on the SAME dialog is rejected
      const rec2 = await mcp.tool("create_event", {
        recurring: true,
        schedule: { kind: "interval", every: 2, unit: "hours" },
        prompt: "Второе регулярное",
      });
      assert.equal(rec2.ok, false);
      assert.match(rec2.error, /максимум 1 регулярное событие/i);

      // 4. Unlimited one-shot events (20 events, including > 400 days out)
      const createdOnceIds = [];
      for (let i = 0; i < 20; i++) {
        const futureIso = new Date(Date.now() + (30 + i * 20) * 24 * 3600 * 1000).toISOString();
        const r = await mcp.tool("create_event", {
          recurring: false,
          at: futureIso,
          prompt: `Разовая задача #${i}`,
        });
        assert.equal(r.ok, true, `expected one-shot #${i} to succeed: ${r.error}`);
        createdOnceIds.push(r.eventId);
      }
      assert.equal(srv1.chatOrchestrator.chatEvents.list(sessionKey, ADMIN_OWNER).length, 21);

      // 5. Separate from timers: waits list & activeWaitsCount stay 0!
      assert.equal(srv1.chatOrchestrator.chatWaits.list(sessionKey, ADMIN_OWNER).length, 0);
      const sessList = await apiCall(port1, "GET", "/app/api/sessions");
      const sessEntry = sessList.data.sessions.find((s) => s.key === sessionKey);
      assert.equal(sessEntry.activeWaitsCount, 0);

      // 6. UI modal API: update recurring event + reject switching one-shot to recurring while recurring exists
      const switchBlocked = await apiCall(port1, "POST", "/app/api/sessions/events/update", {
        body: {
          sessionKey,
          eventId: createdOnceIds[0],
          recurring: true,
          schedule: { kind: "daily", time: "10:00", timezone: "Europe/Moscow" },
        },
      });
      assert.equal(switchBlocked.status, 400);
      assert.equal(switchBlocked.data.ok, false);

      const uiUpdate = await apiCall(port1, "POST", "/app/api/sessions/events/update", {
        body: {
          sessionKey,
          eventId: rec1.eventId,
          enabled: false,
          schedule: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "08:30", timezone: "Europe/Moscow" },
          label: "будни 8:30",
          prompt: "Сводка по будням",
        },
      });
      assert.equal(uiUpdate.status, 200);
      assert.equal(uiUpdate.data.ok, true);
      assert.equal(uiUpdate.data.event.enabled, false);
      assert.equal(uiUpdate.data.event.scheduleText, "по будням в 08:30");

      // Clean up the 20 far-future one-shot events via UI delete + MCP delete
      const uiDel = await apiCall(port1, "POST", "/app/api/sessions/events/delete", {
        body: { sessionKey, eventId: createdOnceIds[0] },
      });
      assert.equal(uiDel.status, 200);
      assert.equal(uiDel.data.events.length, 20);
      for (const id of createdOnceIds.slice(1)) {
        const d = await mcp.tool("delete_event", { eventId: id });
        assert.equal(d.ok, true);
      }

      // 7. Short one-shot event fires and removes itself
      const soonFire = await mcp.tool("create_event", {
        at: new Date(Date.now() + 250).toISOString(),
        prompt: "Разовое пробуждение сейчас",
      });
      assert.equal(soonFire.ok, true);
      await until(() => wakeups.some((w) => w.includes("Разовое пробуждение сейчас")), 4000);
      await until(() => !srv1.chatOrchestrator.chatEvents.list(sessionKey, ADMIN_OWNER).some((e) => e.id === soonFire.eventId), 2000);

      // 8. History endpoint returns remaining recurring event
      const hist = await apiCall(port1, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sessionKey)}`);
      assert.equal(hist.status, 200);
      assert.equal(hist.data.events.length, 1);
      assert.equal(hist.data.events[0].id, rec1.eventId);
      assert.equal(hist.data.defaultTimezone, "Europe/Moscow");

      // 9. Schedule another short one-shot event to verify survival across server restart
      const persistEv = await mcp.tool("create_event", {
        at: new Date(Date.now() + 800).toISOString(),
        prompt: "Событие после рестарта",
      });
      assert.equal(persistEv.ok, true);
    } finally {
      await mcp.close();
    }
  } finally {
    srv1.shutdown();
    await new Promise((r) => srv1.server.close(r));
  }

  // Server #2 on the same SQLite DB: resumes events and fires the persisted one-shot event
  const srv2 = makeServer();
  await new Promise((r) => srv2.server.listen(0, "127.0.0.1", r));
  try {
    await until(() => wakeups.some((w) => w.includes("Событие после рестарта")), 4000);
    const remaining = srv2.chatOrchestrator.chatEvents.list(sessionKey, ADMIN_OWNER);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].recurring, true);
    assert.equal(remaining[0].enabled, false);
  } finally {
    srv2.shutdown();
    await new Promise((r) => srv2.server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("events-modal: renders all schedule modes across wide & narrow viewports, validates and saves/deletes", async () => {
  const calls = { updated: null, deleted: null };
  const sampleEvent = {
    id: "ev_abc123",
    recurring: true,
    enabled: true,
    schedule: { kind: "weekly", days: [1, 3, 5], time: "09:00", timezone: "Europe/Moscow" },
    label: "утренний чек",
    prompt: "Проверь задачи на утро",
    nextFireAt: Date.now() + 3600_000,
  };

  const state = { cols: 88, rows: 30, modal: null };
  const m = createEventConfigModalState(sampleEvent, "sess_1", { hasOtherRecurring: false, defaultTimezone: "Europe/Moscow" });
  state.modal = m;

  const ctx = {
    state,
    draw: () => {},
    updateChatEvent: async (sk, id, patch) => {
      calls.updated = { sk, id, patch };
      return { ok: true };
    },
    deleteChatEvent: async (sk, id) => {
      calls.deleted = { sk, id };
      return { ok: true };
    },
  };
  const modalCloseBtn = (id, w, onClose) => ({ id, type: "button", x: w - 5, y: 0, text: "[×]", onActivate: onClose });
  const modalFooterPair = (w, h, cancel, ok, dotId) => [
    { ...cancel, type: "button", x: w - 26, y: h - 1 },
    { id: dotId, type: "text", x: w - 16, y: h - 1, width: 3, text: " · " },
    { ...ok, type: "button", x: w - 13, y: h - 1 },
  ];

  // Test all schedule kinds across wide and narrow viewports
  for (const cols of [88, 36]) {
    state.cols = cols;
    for (const kind of ["once", "daily", "weekly", "monthly", "interval"]) {
      m.scheduleKind = kind;
      if (kind === "once") {
        m.date = "2099-05-01";
        m.time = "09:00";
      }
      const overlay = buildEventConfigModal(ctx, m, modalCloseBtn, modalFooterPair);
      assert.ok(overlay, `overlay should render for kind=${kind}, cols=${cols}`);
      assert.equal(overlay.type, "overlay");
      for (const it of overlay.items) {
        if (it.type === "text" && typeof it.text === "string") {
          assert.equal(it.text.includes("(") || it.text.includes(")"), false, `UI text should not use parens: ${it.text}`);
        }
      }
      const saveBtn = overlay.items.find((i) => i.id === "ev-save");
      assert.ok(saveBtn);
      assert.equal(saveBtn.disabled, false);
    }
  }

  // Test weekday toggle & save
  m.scheduleKind = "weekly";
  const ov = buildEventConfigModal(ctx, m, modalCloseBtn, modalFooterPair);
  const monBtn = ov.items.find((i) => i.id === "ev-day-1");
  assert.equal(monBtn.color, PALETTE.positive);
  monBtn.onActivate();
  assert.deepEqual(m.days, [3, 5]);

  const ov2 = buildEventConfigModal(ctx, m, modalCloseBtn, modalFooterPair);
  await ov2.items.find((i) => i.id === "ev-save").onActivate();
  assert.equal(calls.updated.id, "ev_abc123");
  assert.deepEqual(calls.updated.patch.schedule.days, [3, 5]);

  // Test two-step delete confirmation
  state.modal = m;
  m.confirmDelete = false;
  const ovDel1 = buildEventConfigModal(ctx, m, modalCloseBtn, modalFooterPair);
  await ovDel1.items.find((i) => i.id === "ev-del").onActivate();
  assert.equal(m.confirmDelete, true);
  assert.equal(calls.deleted, null);
  const ovDel2 = buildEventConfigModal(ctx, m, modalCloseBtn, modalFooterPair);
  assert.equal(ovDel2.items.find((i) => i.id === "ev-del").text, "[точно удалить?]");
  await ovDel2.items.find((i) => i.id === "ev-del").onActivate();
  assert.deepEqual(calls.deleted, { sk: "sess_1", id: "ev_abc123" });
});

test("chat events: recurring event reschedules itself after firing & defers when session is busy", async () => {
  const { createAmadeusDb } = await import("./db.mjs");
  const { createChatEvents } = await import("./chat-events.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-ev-recur-"));
  const db = createAmadeusDb({ dbPath: path.join(tmp, "amadeus.db") });
  const sess = db.createSession(ADMIN_OWNER, { title: "Ежедневный", engine: "codex" });

  let nowMs = Date.UTC(2026, 11, 28, 5, 59, 59, 850); // 08:59:59.850 MSK (150ms before 09:00 MSK)
  let busy = true;
  const fired = [];
  const events = createChatEvents({
    db,
    hasActiveRun: () => busy,
    startWakeupTurn: (req) => fired.push(req),
    notify: () => {},
    clock: () => nowMs,
  });

  try {
    const res = events.createEvent({
      owner: ADMIN_OWNER,
      callerKey: sess.key,
      recurring: true,
      schedule: { kind: "daily", time: "09:00", timezone: "Europe/Moscow" },
      prompt: "Доброе утро!",
      label: "утро",
    });
    assert.equal(res.ok, true);
    const firstFire = res.event.nextFireAt;
    assert.equal(firstFire, Date.UTC(2026, 11, 28, 6, 0, 0));

    // Advance virtual clock past 09:00 MSK while session is busy
    nowMs = Date.UTC(2026, 11, 28, 6, 0, 1);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(fired.length, 0, "must not fire while session has active run");

    // Finish active turn -> queued recurring event fires immediately and schedules tomorrow 09:00 MSK!
    busy = false;
    events.onTurnFinished(sess.key, ADMIN_OWNER);
    assert.equal(fired.length, 1);
    assert.equal(fired[0].origin.source, "event");
    assert.equal(fired[0].origin.recurring, true);
    assert.match(fired[0].text, /сработало регулярное событие/);
    assert.match(fired[0].text, /Доброе утро!/);

    const afterList = events.list(sess.key, ADMIN_OWNER);
    assert.equal(afterList.length, 1);
    assert.equal(afterList[0].lastFiredAt, nowMs);
    assert.equal(afterList[0].nextFireAt, Date.UTC(2026, 11, 29, 6, 0, 0));
  } finally {
    events.stop();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
