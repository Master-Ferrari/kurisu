import { setTimeout as delay } from "node:timers/promises";

const MODE_RANK = { normal: 1, fast: 2, hard: 3 };
const BLOCKING_PHASES = new Set(["draining", "switching", "offline"]);
const TERMINAL_PHASES = new Set(["updated", "rolled-back", "failed", "current"]);

function normalizeMode(raw) {
  if (raw === true) return "hard";
  if (raw === false || raw === undefined || raw === null || raw === "") return "normal";
  const s = String(raw).trim().toLowerCase();
  if (s === "normal" || s === "fast" || s === "hard") return s;
  return "normal";
}

export function createNodeUpdates(routes, sleep = delay, opts = {}) {
  const jobs = new Map();
  let pool = null;
  let onChange = null;
  let getHubRelease = null;
  let getHubNodeVersion = null;
  let getUpdateMode = () => "normal";
  let isNodeAutoUpdateEnabled = () => true;
  let abortNodeRuns = null;
  let pendingQueuedForNode = () => 0;
  let minSupportedVersion = Number.isSafeInteger(opts.minSupportedVersion) && opts.minSupportedVersion > 0
    ? opts.minSupportedVersion
    : 1;
  let switchTimeoutMs = Number.isFinite(opts.switchTimeoutMs) && opts.switchTimeoutMs > 0
    ? opts.switchTimeoutMs
    : 150_000;
  let logger = opts.log !== undefined ? opts.log : (msg) => console.log(msg);
  let lastHubVersion = null;
  let closed = false;
  let syncing = false;

  const isSupportedLink = (link) => Boolean(
    link && Number.isSafeInteger(link.version) && link.version >= minSupportedVersion
  );
  const blocked = (id) => BLOCKING_PHASES.has(jobs.get(id)?.phase);
  const busy = (id) => pool?.busy(id) || 0;
  const queued = (id) => {
    try { return Number(pendingQueuedForNode?.(id)) || 0; }
    catch { return 0; }
  };

  function logPhase(id, job, phase, detail = "") {
    if (typeof logger !== "function") return;
    const fromVer = job?.fromVersion ?? routes.get(id)?.link?.version ?? null;
    const target = job?.target ?? null;
    const info = detail || (phase === "failed" ? job?.error || "" : "");
    const suffix = info ? ` (${info})` : "";
    try {
      logger(`[node-update] ${id} v${fromVer ?? "?"} -> v${target ?? "?"}: ${phase}${suffix}`);
    } catch {}
  }

  function setPhase(id, job, phase, detail = "") {
    if (job.phase === phase) return;
    const wasBlocked = BLOCKING_PHASES.has(job.phase);
    job.phase = phase;
    if (TERMINAL_PHASES.has(phase)) {
      job.updatedAt = Date.now();
    }
    logPhase(id, job, phase, detail);
    const isNowBlocked = BLOCKING_PHASES.has(phase);
    if (!closed) {
      try { onChange?.(id, phase); } catch {}
      if (wasBlocked && !isNowBlocked) {
        try { pool?.dispatch?.(); } catch {}
      }
    }
  }

  function status(id) {
    const link = routes.get(id)?.link;
    const job = jobs.get(id);
    const hubVersion = typeof getHubNodeVersion === "function"
      ? (getHubNodeVersion() ?? lastHubVersion)
      : lastHubVersion;
    const unsupported = Boolean(link && !isSupportedLink(link));
    const rawPhase = unsupported
      ? "unsupported"
      : (job?.phase || (!link ? "offline" : "idle"));
    const phase = !link && (rawPhase === "idle" || rawPhase === "current") ? "offline" : rawPhase;
    return {
      id,
      version: link?.version ?? null,
      fromVersion: job?.fromVersion ?? null,
      hubVersion,
      active: busy(id),
      queued: queued(id),
      mode: job?.mode || null,
      phase,
      target: job?.target,
      error: job?.error ?? (unsupported && link?.version != null ? "ноде нужен новый базовый образ" : undefined),
      updatedAt: job?.updatedAt ?? null,
    };
  }

  function cancel(id) {
    const job = jobs.get(id);
    if (!job || !job.running) return status(id);
    if (job.phase === "switching") return status(id);
    job.cancelled = true;
    setPhase(id, job, "idle", "cancelled");
    job.running = false;
    jobs.delete(id);
    if (!closed) pool?.dispatch?.();
    return status(id);
  }

  async function run(id, link, job) {
    const current = () => !closed && !job.cancelled && routes.get(id)?.link === link;
    try {
      const release = typeof getHubRelease === "function" ? await getHubRelease() : null;
      lastHubVersion = Number.isSafeInteger(release?.version) && release.version > 0 ? release.version : null;
      const target = release?.version;
      const bytes = release?.bytes;
      if (!Number.isSafeInteger(target) || target < 1 || !bytes?.length) {
        setPhase(id, job, "idle");
        return;
      }
      if (target <= link.version) {
        job.target = target;
        setPhase(id, job, "current");
        return;
      }
      job.target = target;
      const bundleB64 = Buffer.isBuffer(bytes) ? bytes.toString("base64") : Buffer.from(bytes).toString("base64");
      let preStaged = false;
      if (link.supportsStage) {
        try {
          const staged = await link.call("update", {
            action: "stage",
            target,
            bundle: bundleB64,
            ...(job.forceStage ? { force: true, forceStage: true } : {}),
          });
          if (staged === target) {
            preStaged = true;
          } else if (staged === 0) {
            throw Error("stage rejected");
          }
        } catch (err) {
          if (err?.message === "stage rejected") throw err;
          // Older node or unsupported stage action: fall back to sending bundle on apply.
        }
      }

      const applyPayload = (force) => ({
        action: "apply",
        target,
        ...(preStaged ? {} : { bundle: bundleB64 }),
        force,
        ...(job.forceStage ? { forceStage: true } : {}),
      });

      let switched = false;

      while (current()) {
        if (!job.manual && !isNodeAutoUpdateEnabled(id)) {
          job.cancelled = true;
          setPhase(id, job, "idle", "auto-update disabled");
          return;
        }
        const mode = job.mode;
        if (mode === "hard") {
          setPhase(id, job, "switching");
          try { abortNodeRuns?.(id); } catch {}
          const result = await link.call("update", applyPayload(true));
          if (result === "switching") {
            switched = true;
            break;
          }
          throw Error("invalid switch response");
        }
        if (mode === "fast") {
          setPhase(id, job, "draining");
          if (busy(id) === 0) {
            setPhase(id, job, "switching");
            if (busy(id) > 0) {
              setPhase(id, job, "draining");
            } else {
              const result = await link.call("update", applyPayload(false));
              if (result === "switching") {
                switched = true;
                break;
              }
              if (result !== "busy") throw Error("invalid switch response");
              setPhase(id, job, "draining");
            }
          }
        } else {
          // mode === "normal": wait passively without blocking this node's sessions
          setPhase(id, job, "waiting");
          if (busy(id) === 0 && queued(id) === 0) {
            setPhase(id, job, "switching");
            if (busy(id) > 0 || queued(id) > 0) {
              setPhase(id, job, "waiting");
            } else {
              const result = await link.call("update", applyPayload(false));
              if (result === "switching") {
                switched = true;
                break;
              }
              if (result !== "busy") throw Error("invalid switch response");
              setPhase(id, job, "waiting");
            }
          }
        }
        await sleep(250);
      }

      if (!switched || closed || job.cancelled) {
        if (!switched && !closed && !job.cancelled) {
          setPhase(id, job, "idle");
        }
        return;
      }
      setPhase(id, job, "switching");
      const deadline = Date.now() + switchTimeoutMs;
      while (!closed && routes.has(id)) {
        const next = routes.get(id).link;
        if (next && next !== link) {
          if (next.version === target) {
            setPhase(id, job, "updated");
          } else {
            setPhase(id, job, "rolled-back", `вернулась v${next.version ?? "?"}`);
          }
          return;
        }
        if (Date.now() > deadline) {
          throw Error(next ? "нода не перезапустилась" : "нода не вернулась после перезапуска");
        }
        await sleep(500);
      }
    } catch (err) {
      if (!job.cancelled) {
        job.error = String(err?.message || err).slice(0, 200);
        setPhase(id, job, "failed", job.error);
      }
    } finally {
      job.running = false;
      if (!closed) pool?.dispatch?.();
    }
  }

  function request(id, modeArg = undefined, { manual = true } = {}) {
    const link = routes.get(id)?.link;
    const mode = normalizeMode(modeArg ?? getUpdateMode());
    const job = jobs.get(id);
    if (job?.running) {
      if (MODE_RANK[mode] > MODE_RANK[job.mode]) {
        job.mode = mode;
      }
      if (manual) {
        job.manual = true;
        job.forceStage = true;
      }
    } else if (isSupportedLink(link)) {
      const next = {
        running: true,
        phase: "checking",
        mode,
        manual: Boolean(manual),
        forceStage: Boolean(manual),
        fromVersion: link.version,
        link,
        cancelled: false,
        updatedAt: null,
      };
      jobs.set(id, next);
      void run(id, link, next);
    } else {
      throw Object.assign(Error(link ? "ноде нужен новый базовый образ" : "нода не в сети"), { status: 409 });
    }
    return status(id);
  }

  async function syncFromHub() {
    if (closed || syncing) return;
    syncing = true;
    try {
      const release = typeof getHubRelease === "function" ? await getHubRelease() : null;
      lastHubVersion = Number.isSafeInteger(release?.version) && release.version > 0 ? release.version : null;
      if (!release?.version || !release?.bytes?.length) {
        for (const [id, job] of [...jobs.entries()]) {
          if (job.running && !job.manual && (job.phase === "waiting" || job.phase === "draining")) {
            cancel(id);
          }
        }
        return;
      }
      const mode = normalizeMode(getUpdateMode());
      for (const [id, route] of routes.entries()) {
        const link = route.link;
        if (!isSupportedLink(link)) continue;
        if (!isNodeAutoUpdateEnabled(id)) {
          const existing = jobs.get(id);
          if (existing?.running && !existing.manual && (existing.phase === "waiting" || existing.phase === "draining")) {
            cancel(id);
          }
          continue;
        }
        if (link.version < release.version) {
          const existing = jobs.get(id);
          if (existing?.running) {
            if (MODE_RANK[mode] > MODE_RANK[existing.mode]) {
              existing.mode = mode;
            }
          } else if (
            existing?.target === release.version &&
            (existing.phase === "rolled-back" ||
              (existing.phase === "failed" && (existing.link === link || existing.error === "stage rejected")))
          ) {
            continue;
          } else {
            request(id, mode, { manual: false });
          }
        } else {
          const existing = jobs.get(id);
          if (existing && !existing.running && (existing.phase === "failed" || existing.phase === "rolled-back") && (existing.target || 0) <= link.version) {
            existing.error = undefined;
            setPhase(id, existing, "updated");
          }
        }
      }
    } catch (err) {
      console.warn("hub node update sync", err?.message || err);
    } finally {
      syncing = false;
    }
  }

  return {
    blocked,
    request,
    cancel,
    status,
    syncFromHub,
    configure(opts = {}) {
      if (opts.getHubRelease !== undefined) getHubRelease = opts.getHubRelease;
      if (opts.getHubNodeVersion !== undefined) getHubNodeVersion = opts.getHubNodeVersion;
      if (opts.getUpdateMode !== undefined) getUpdateMode = opts.getUpdateMode;
      if (opts.isNodeAutoUpdateEnabled !== undefined) isNodeAutoUpdateEnabled = opts.isNodeAutoUpdateEnabled;
      if (opts.abortNodeRuns !== undefined) abortNodeRuns = opts.abortNodeRuns;
      if (opts.pendingQueuedForNode !== undefined) pendingQueuedForNode = opts.pendingQueuedForNode;
      if (opts.minSupportedVersion !== undefined && Number.isSafeInteger(opts.minSupportedVersion) && opts.minSupportedVersion > 0) {
        minSupportedVersion = opts.minSupportedVersion;
      }
      if (opts.switchTimeoutMs !== undefined && Number.isFinite(opts.switchTimeoutMs) && opts.switchTimeoutMs > 0) {
        switchTimeoutMs = opts.switchTimeoutMs;
      }
      if (opts.log !== undefined) logger = opts.log;
    },
    bind(p, onPhaseChange = null) {
      pool = p;
      onChange = typeof onPhaseChange === "function" ? onPhaseChange : null;
    },
    close() {
      closed = true;
    },
  };
}
