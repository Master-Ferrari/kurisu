#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODE_RANK = { normal: 1, fast: 2, hard: 3 };

export function normalizeRestartMode(raw) {
  if (raw === undefined || raw === null || raw === "") return "normal";
  const s = String(raw).trim().toLowerCase();
  if (s === "normal" || s === "wait" || s === "gentle" || s === "passive") return "normal";
  if (s === "fast" || s === "drain" || s === "draining" || s === "accelerated") return "fast";
  if (s === "hard" || s === "force" || s === "abort" || s === "immediate") return "hard";
  return null;
}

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
  defaultHardDelayMs = 150,
  clock = () => Date.now(),
  serverStartedAt = Date.now(),
} = {}) {
  let state = "idle"; // "idle" | "waiting" | "draining" | "restarting"
  let mode = null; // null | "normal" | "fast" | "hard"
  let requestedAt = null;
  let reason = "";
  let scheduledExitAt = null;
  let activeGraceMs = defaultGraceMs;
  let exitTimer = null;
  let unsubIdle = null;
  let unsubBusy = null;
  let wasPollerRunning = false;
  let pollerStopped = false;

  function clearExitTimer() {
    if (exitTimer) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    scheduledExitAt = null;
  }

  function clearListeners() {
    if (unsubIdle) {
      unsubIdle();
      unsubIdle = null;
    }
    if (unsubBusy) {
      unsubBusy();
      unsubBusy = null;
    }
  }

  function stopTelegramPollerOnce() {
    if (pollerStopped) return;
    pollerStopped = true;
    wasPollerRunning = Boolean(telegramPoller?.isRunning?.());
    if (telegramPoller?.stop) {
      Promise.resolve(telegramPoller.stop()).catch(() => {});
    }
  }

  function pendingQueuedCount() {
    if (typeof chatOrchestrator.queuedTurns?.pendingCount === "function") {
      return chatOrchestrator.queuedTurns.pendingCount();
    }
    return chatOrchestrator.queuedTurns?.count?.() ?? 0;
  }

  function isBusyForCurrentMode() {
    if (state === "draining") {
      return chatOrchestrator.hasBusyRuns();
    }
    if (state === "waiting") {
      return chatOrchestrator.hasBusyRuns() || pendingQueuedCount() > 0;
    }
    return true;
  }

  function status() {
    const activeRuns = chatOrchestrator.listActiveRuns();
    const pendingQueued = pendingQueuedCount();
    return {
      ok: true,
      state,
      mode,
      draining: Boolean(chatOrchestrator.isDraining?.()),
      pid: process.pid,
      serverStartedAt,
      requestedAt,
      reason,
      scheduledExitAt,
      activeRuns,
      totalActive: activeRuns.length,
      busy: chatOrchestrator.hasBusyRuns(),
      queuedCount: chatOrchestrator.queuedTurns?.count?.() ?? 0,
      pendingQueuedCount: pendingQueued,
    };
  }

  function executeNow() {
    clearExitTimer();
    if (state !== "waiting" && state !== "draining") return;
    if (isBusyForCurrentMode()) {
      return;
    }
    const execMode = mode || "fast";
    state = "restarting";
    clearListeners();
    if (!chatOrchestrator.isDraining?.()) {
      chatOrchestrator.setDraining(true);
    }
    stopTelegramPollerOnce();
    if (typeof onExecuteRestart === "function") {
      onExecuteRestart({ mode: execMode, reason, requestedAt, abortedCount: 0 });
    }
  }

  function scheduleExit(delayMs) {
    if (state !== "waiting" && state !== "draining") return;
    if (isBusyForCurrentMode()) {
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
    const nextMode = normalizeRestartMode(opts?.mode);
    if (!nextMode) {
      return {
        ok: false,
        status: 400,
        error: `Неизвестный режим перезапуска "${opts?.mode}". Используй: normal, fast или hard`,
      };
    }

    if (state === "restarting") {
      return { ...status(), alreadyScheduled: true };
    }

    let escalated = false;
    let previousMode = null;
    if (state !== "idle") {
      const currentRank = MODE_RANK[mode] || 0;
      const nextRank = MODE_RANK[nextMode] || 0;
      if (nextRank <= currentRank) {
        return { ...status(), alreadyScheduled: true };
      }
      escalated = true;
      previousMode = mode;
    }

    if (!requestedAt) {
      requestedAt = clock();
    }
    const nextReason = String(opts?.reason || "").trim().slice(0, 200);
    if (nextReason || !escalated) {
      reason = nextReason;
    }
    if (opts?.graceMs !== undefined || !escalated) {
      activeGraceMs = clampMs(opts?.graceMs, defaultGraceMs);
    }
    const idleDelayMs = clampMs(opts?.idleDelayMs ?? opts?.delayMs, defaultIdleDelayMs);
    const hardDelayMs = clampMs(opts?.hardDelayMs ?? opts?.delayMs ?? opts?.idleDelayMs, defaultHardDelayMs, 0, 5_000);

    if (nextMode === "hard") {
      clearExitTimer();
      clearListeners();
      mode = "hard";
      state = "restarting";
      if (!chatOrchestrator.isDraining?.()) {
        chatOrchestrator.setDraining(true);
      }
      stopTelegramPollerOnce();
      const abortedCount = typeof chatOrchestrator.abortAllRuns === "function"
        ? chatOrchestrator.abortAllRuns()
        : 0;
      scheduledExitAt = clock() + hardDelayMs;
      exitTimer = setTimeout(() => {
        exitTimer = null;
        if (typeof onExecuteRestart === "function") {
          onExecuteRestart({ mode: "hard", reason, requestedAt, abortedCount });
        }
      }, hardDelayMs);
      exitTimer.unref?.();
      return {
        ...status(),
        alreadyScheduled: false,
        abortedCount,
        ...(escalated ? { escalated: true, previousMode } : {}),
      };
    }

    if (nextMode === "fast") {
      clearExitTimer();
      clearListeners();
      mode = "fast";
      state = "draining";
      chatOrchestrator.setDraining(true);
      stopTelegramPollerOnce();
      unsubIdle = chatOrchestrator.onIdle(() => {
        if (state === "draining") {
          scheduleExit(activeGraceMs);
        }
      });
      if (!isBusyForCurrentMode()) {
        scheduleExit(idleDelayMs);
      }
      return {
        ...status(),
        alreadyScheduled: false,
        ...(escalated ? { escalated: true, previousMode } : {}),
      };
    }

    // nextMode === "normal": wait passively without draining or blocking new requests
    clearExitTimer();
    clearListeners();
    mode = "normal";
    state = "waiting";
    unsubBusy = chatOrchestrator.onBusy?.(() => {
      if (state === "waiting") {
        clearExitTimer();
      }
    }) || null;
    unsubIdle = chatOrchestrator.onIdle(() => {
      if (state === "waiting" && !isBusyForCurrentMode()) {
        scheduleExit(activeGraceMs);
      }
    });
    if (!isBusyForCurrentMode()) {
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
    const wasDraining = state === "draining";
    clearExitTimer();
    clearListeners();
    state = "idle";
    mode = null;
    requestedAt = null;
    reason = "";
    if (wasDraining) {
      chatOrchestrator.setDraining(false);
      if (wasPollerRunning && telegramPoller?.start) {
        try {
          telegramPoller.start();
        } catch {}
      }
    }
    wasPollerRunning = false;
    pollerStopped = false;
    return { ...status(), cancelled: true };
  }

  function dispose() {
    clearExitTimer();
    clearListeners();
  }

  return { status, request, cancel, dispose };
}

async function runCli(argv) {
  const args = argv.slice(2);
  let action = "request";
  let restartMode = null;
  let reason = "";
  let graceMs;
  let delayMs;
  let wait = false;

  const setRestartMode = (next) => {
    if (restartMode && restartMode !== next) {
      throw new Error(`Conflicting restart mode flags: ${restartMode} vs ${next}`);
    }
    restartMode = next;
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--status" || a === "-s") action = "status";
    else if (a === "--cancel" || a === "-c") action = "cancel";
    else if (a === "--wait" || a === "-w") wait = true;
    else if (a === "--normal") setRestartMode("normal");
    else if (a === "--fast" || a === "--drain") setRestartMode("fast");
    else if (a === "--hard" || a === "--force") setRestartMode("hard");
    else if (a === "--mode" || a === "-m") {
      if (i + 1 >= args.length) throw new Error("--mode requires a value: normal, fast, or hard");
      const parsed = normalizeRestartMode(args[++i]);
      if (!parsed) throw new Error(`Unknown restart mode "${args[i]}". Expected: normal, fast, or hard`);
      setRestartMode(parsed);
    } else if (a === "--reason" && i + 1 < args.length) reason = args[++i];
    else if (a === "--grace-ms" && i + 1 < args.length) graceMs = Number(args[++i]);
    else if (a === "--delay-ms" && i + 1 < args.length) delayMs = Number(args[++i]);
    else if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: node safe-restart.mjs [options]",
          "  (default)         Normal restart: wait until all dialogs naturally go idle (does not pause/queue new requests)",
          "  --normal          Explicit normal restart (default)",
          "  --fast, --drain   Accelerated restart: drain active dialogs, queue new requests in SQLite, restart once idle",
          "  --hard, --force   Hard restart: abort active dialogs immediately and restart now",
          "  --mode MODE, -m   Explicit mode: normal | fast | hard",
          "  --status, -s      Inspect current restart status",
          "  --cancel, -c      Cancel a pending normal/fast restart",
          "  --reason TEXT     Attach a short reason string",
          "  --grace-ms MS     Delay after last active dialog finishes (default 1500; normal/fast)",
          "  --delay-ms MS     Delay when already idle (default 2000; or flush delay for hard, default 150)",
          "  --wait, -w        Wait until the restarted process comes back online",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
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
  if (action === "status") {
    result = await callApi("GET", "/internal/safe-restart");
  } else if (action === "cancel") {
    result = await callApi("POST", "/internal/safe-restart/cancel", {});
  } else {
    const effectiveMode = restartMode || "normal";
    const payload = {
      mode: effectiveMode,
      ...(reason ? { reason } : {}),
      ...(Number.isFinite(graceMs) ? { graceMs } : {}),
      ...(Number.isFinite(delayMs) ? { delayMs, idleDelayMs: delayMs } : {}),
    };
    result = await callApi("POST", "/internal/safe-restart", payload);
  }

  console.log(JSON.stringify(result, null, 2));

  if (action === "request" && wait) {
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
