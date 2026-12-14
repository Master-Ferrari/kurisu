#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function clampMs(val, fallback, min = 0, max = 30_000) {
  if (val === undefined || val === null || val === "") return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function createSafeRestartController({
  chatOrchestrator,
  telegramPoller = null,
  onExecuteRestart,
  defaultGraceMs = 1500,
  defaultIdleDelayMs = 2000,
  clock = () => Date.now(),
  serverStartedAt = Date.now(),
} = {}) {
  let state = "idle"; // "idle" | "draining" | "restarting"
  let requestedAt = null;
  let reason = "";
  let scheduledExitAt = null;
  let activeGraceMs = defaultGraceMs;
  let exitTimer = null;
  let unsubIdle = null;
  let wasPollerRunning = false;

  function clearExitTimer() {
    if (exitTimer) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    scheduledExitAt = null;
  }

  function status() {
    const activeRuns = chatOrchestrator.listActiveRuns();
    return {
      ok: true,
      state,
      draining: state === "draining" || state === "restarting",
      pid: process.pid,
      serverStartedAt,
      requestedAt,
      reason,
      scheduledExitAt,
      activeRuns,
      totalActive: activeRuns.length,
      busy: chatOrchestrator.hasBusyRuns(),
      queuedCount: chatOrchestrator.queuedTurns?.count?.() ?? 0,
    };
  }

  function executeNow() {
    clearExitTimer();
    if (state !== "draining") return;
    if (chatOrchestrator.hasBusyRuns()) {
      return;
    }
    state = "restarting";
    if (unsubIdle) {
      unsubIdle();
      unsubIdle = null;
    }
    if (typeof onExecuteRestart === "function") {
      onExecuteRestart({ reason, requestedAt });
    }
  }

  function scheduleExit(delayMs) {
    if (state !== "draining") return;
    if (chatOrchestrator.hasBusyRuns()) {
      clearExitTimer();
      return;
    }
    clearExitTimer();
    const waitMs = Math.max(0, Math.floor(Number(delayMs) || 0));
    scheduledExitAt = clock() + waitMs;
    exitTimer = setTimeout(() => {
      exitTimer = null;
      executeNow();
    }, waitMs);
    exitTimer.unref?.();
  }

  function request(opts = {}) {
    if (state === "draining" || state === "restarting") {
      return { ...status(), alreadyScheduled: true };
    }
    state = "draining";
    requestedAt = clock();
    reason = String(opts?.reason || "").trim().slice(0, 200);
    activeGraceMs = clampMs(opts?.graceMs, defaultGraceMs);
    const idleDelayMs = clampMs(opts?.idleDelayMs, defaultIdleDelayMs);

    chatOrchestrator.setDraining(true);
    wasPollerRunning = Boolean(telegramPoller?.isRunning?.());
    if (telegramPoller?.stop) {
      Promise.resolve(telegramPoller.stop()).catch(() => {});
    }

    unsubIdle = chatOrchestrator.onIdle(() => {
      if (state === "draining") {
        scheduleExit(activeGraceMs);
      }
    });

    if (!chatOrchestrator.hasBusyRuns()) {
      scheduleExit(idleDelayMs);
    }

    return { ...status(), alreadyScheduled: false };
  }

  function cancel() {
    if (state === "idle") {
      return { ...status(), cancelled: false, message: "Перезапуск не запланирован" };
    }
    if (state === "restarting") {
      return {
        ...status(),
        ok: false,
        cancelled: false,
        error: "Перезапуск уже выполняется и не может быть отменён",
      };
    }
    clearExitTimer();
    if (unsubIdle) {
      unsubIdle();
      unsubIdle = null;
    }
    state = "idle";
    requestedAt = null;
    reason = "";
    chatOrchestrator.setDraining(false);
    if (wasPollerRunning && telegramPoller?.start) {
      try {
        telegramPoller.start();
      } catch {}
    }
    wasPollerRunning = false;
    return { ...status(), cancelled: true };
  }

  function dispose() {
    clearExitTimer();
    if (unsubIdle) {
      unsubIdle();
      unsubIdle = null;
    }
  }

  return { status, request, cancel, dispose };
}

async function runCli(argv) {
  const args = argv.slice(2);
  let mode = "request";
  let reason = "";
  let graceMs;
  let idleDelayMs;
  let wait = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--status" || a === "-s") mode = "status";
    else if (a === "--cancel" || a === "-c") mode = "cancel";
    else if (a === "--wait" || a === "-w") wait = true;
    else if (a === "--reason" && i + 1 < args.length) reason = args[++i];
    else if (a === "--grace-ms" && i + 1 < args.length) graceMs = Number(args[++i]);
    else if (a === "--delay-ms" && i + 1 < args.length) idleDelayMs = Number(args[++i]);
    else if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: node safe-restart.mjs [options]",
          "  (default)       Request graceful drain & auto-restart when all dialogs finish",
          "  --status, -s    Inspect current safe-restart / draining status",
          "  --cancel, -c    Cancel a pending draining restart",
          "  --reason TEXT   Attach a short reason string",
          "  --grace-ms MS   Delay after last active dialog finishes (default 1500)",
          "  --delay-ms MS   Delay when server is already idle (default 2000)",
          "  --wait, -w      Wait until the restarted process comes back online",
        ].join("\n"),
      );
      process.exit(0);
    }
  }

  const host = process.env.AMADEUS_CHAT_HOST || "127.0.0.1";
  const port = Number(process.env.AMADEUS_CHAT_PORT || 24785);
  const baseUrl = (process.env.AMADEUS_CHAT_URL || `http://${host}:${port}`).replace(/\/+$/, "");
  const keyPath = process.env.AMADEUS_CHAT_KEY_PATH || "/home/nv1c56f5f39540/.config/amadeus-chat-api.key";
  const key = fs.readFileSync(keyPath, "utf8").trim();

  async function callApi(method, endpoint, body = null) {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers: {
        "x-amadeus-internal-key": key,
        ...(body !== null ? { "content-type": "application/json" } : {}),
      },
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  let result;
  if (mode === "status") {
    result = await callApi("GET", "/internal/safe-restart");
  } else if (mode === "cancel") {
    result = await callApi("POST", "/internal/safe-restart/cancel", {});
  } else {
    const payload = {
      ...(reason ? { reason } : {}),
      ...(Number.isFinite(graceMs) ? { graceMs } : {}),
      ...(Number.isFinite(idleDelayMs) ? { idleDelayMs } : {}),
    };
    result = await callApi("POST", "/internal/safe-restart", payload);
  }

  console.log(JSON.stringify(result, null, 2));

  if (mode === "request" && wait) {
    const oldPid = result.pid;
    const oldStart = result.serverStartedAt;
    const deadline = Date.now() + 30 * 60 * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const cur = await callApi("GET", "/internal/safe-restart");
        if (cur.pid !== oldPid || cur.serverStartedAt !== oldStart) {
          console.log(JSON.stringify({ restarted: true, pid: cur.pid, serverStartedAt: cur.serverStartedAt }));
          return;
        }
      } catch {
        // Expected briefly while systemd swaps processes.
      }
    }
    throw new Error("Timed out waiting for server restart");
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli(process.argv).catch((err) => {
    console.error(`[safe-restart] ${err?.message || err}`);
    process.exit(1);
  });
}
