import { setTimeout as delay } from "node:timers/promises";

const MODE_RANK = { normal: 1, fast: 2, hard: 3 };
const BLOCKING_PHASES = new Set(["draining", "switching", "offline"]);

function normalizeMode(raw) {
  if (raw === true) return "hard";
  if (raw === false || raw === undefined || raw === null || raw === "") return "normal";
  const s = String(raw).trim().toLowerCase();
  if (s === "normal" || s === "fast" || s === "hard") return s;
  return "normal";
}

export function createNodeUpdates(routes, sleep = delay) {
  const jobs = new Map();
  let pool = null;
  let onChange = null;
  let getHubRelease = null;
  let getUpdateMode = () => "normal";
  let isNodeAutoUpdateEnabled = () => true;
  let abortNodeRuns = null;
  let pendingQueuedForNode = () => 0;
  let closed = false;
  let syncing = false;

  const blocked = (id) => BLOCKING_PHASES.has(jobs.get(id)?.phase);
  const busy = (id) => pool?.busy(id) || 0;
  const queued = (id) => {
    try { return Number(pendingQueuedForNode?.(id)) || 0; }
    catch { return 0; }
  };

  function setPhase(id, job, phase) {
    if (job.phase === phase) return;
    const wasBlocked = BLOCKING_PHASES.has(job.phase);
    job.phase = phase;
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
    return {
      id,
      version: link?.version ?? null,
      active: busy(id),
      queued: queued(id),
      mode: job?.mode || null,
      phase: job?.phase || (!link ? "offline" : link.version == null ? "unsupported" : "idle"),
      target: job?.target,
      error: job?.error,
    };
  }

  function cancel(id) {
    const job = jobs.get(id);
    if (!job || !job.running) return status(id);
    if (job.phase === "switching") return status(id);
    job.cancelled = true;
    setPhase(id, job, "idle");
    job.running = false;
    jobs.delete(id);
    if (!closed) pool?.dispatch?.();
    return status(id);
  }

  async function run(id, link, job) {
    const current = () => !closed && !job.cancelled && routes.get(id)?.link === link;
    try {
      const release = typeof getHubRelease === "function" ? await getHubRelease() : null;
      const target = release?.version;
      const bytes = release?.bytes;
      if (!Number.isSafeInteger(target) || target < 1 || !bytes?.length) {
        setPhase(id, job, "idle");
        return;
      }
      if (target <= link.version) {
        setPhase(id, job, "current");
        return;
      }
      job.target = target;
      const bundleB64 = Buffer.isBuffer(bytes) ? bytes.toString("base64") : Buffer.from(bytes).toString("base64");
      let switched = false;

      while (current()) {
        if (!job.manual && !isNodeAutoUpdateEnabled(id)) {
          job.cancelled = true;
          setPhase(id, job, "idle");
          return;
        }
        const mode = job.mode;
        if (mode === "hard") {
          setPhase(id, job, "switching");
          try { abortNodeRuns?.(id); } catch {}
          const result = await link.call("update", { action: "apply", target, bundle: bundleB64, force: true });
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
              const result = await link.call("update", { action: "apply", target, bundle: bundleB64, force: false });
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
              const result = await link.call("update", { action: "apply", target, bundle: bundleB64, force: false });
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

      if (!switched || closed || job.cancelled) return;
      setPhase(id, job, "switching");
      const deadline = Date.now() + 150_000;
      while (!closed && routes.has(id)) {
        const next = routes.get(id).link;
        if (next && next !== link) {
          setPhase(id, job, next.version === target ? "updated" : "rolled-back");
          return;
        }
        if (Date.now() > deadline) {
          if (next) throw Error("node did not restart");
          setPhase(id, job, "offline");
        }
        await sleep(500);
      }
    } catch (err) {
      if (!job.cancelled) {
        job.error = String(err?.message || err).slice(0, 200);
        setPhase(id, job, "failed");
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
      if (manual) job.manual = true;
    } else if (link?.version != null) {
      const next = { running: true, phase: "checking", mode, manual: Boolean(manual), cancelled: false };
      jobs.set(id, next);
      void run(id, link, next);
    } else {
      throw Object.assign(Error(link ? "node needs a new base image" : "node offline"), { status: 409 });
    }
    return status(id);
  }

  async function syncFromHub() {
    if (closed || syncing) return;
    syncing = true;
    try {
      const release = typeof getHubRelease === "function" ? await getHubRelease() : null;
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
        if (!link || link.version == null) continue;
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
          } else {
            request(id, mode, { manual: false });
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
      if (opts.getUpdateMode !== undefined) getUpdateMode = opts.getUpdateMode;
      if (opts.isNodeAutoUpdateEnabled !== undefined) isNodeAutoUpdateEnabled = opts.isNodeAutoUpdateEnabled;
      if (opts.abortNodeRuns !== undefined) abortNodeRuns = opts.abortNodeRuns;
      if (opts.pendingQueuedForNode !== undefined) pendingQueuedForNode = opts.pendingQueuedForNode;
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
