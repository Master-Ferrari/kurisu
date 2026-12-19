import { setTimeout as delay } from "node:timers/promises";

const feed = "https://raw.githubusercontent.com/Master-Ferrari/kurisu/amadeus-node-releases/version.txt";
const blocking = new Set(["draining", "switching", "offline"]);
export function createNodeUpdates(routes, sleep = delay) {
  const jobs = new Map();
  let pool;
  let onChange;
  let timer;
  let closed = false;
  const blocked = id => blocking.has(jobs.get(id)?.phase);
  const busy = id => pool?.busy(id) || 0;
  function setPhase(id, job, phase) {
    if (job.phase === phase) return;
    job.phase = phase;
    if (!closed) {
      try { onChange?.(id, phase); } catch {}
    }
  }
  function status(id) {
    const link = routes.get(id)?.link;
    const job = jobs.get(id);
    return { id, version: link?.version ?? null, active: busy(id),
      phase: job?.phase || (!link ? "offline" : link.version == null ? "unsupported" : "idle"),
      target: job?.target, force: job?.force, error: job?.error };
  }
  async function run(id, link, job) {
    const current = () => !closed && routes.get(id)?.link === link;
    try {
      const target = await link.call("update", { action: "check" });
      if (!Number.isSafeInteger(target) || target < 0) throw Error("invalid node response");
      if (!target || target === link.version) {
        setPhase(id, job, "current");
        return;
      }
      job.target = target;
      setPhase(id, job, "draining");
      while (current()) {
        if (job.force || !busy(id)) {
          const result = await link.call("update", { action: "apply", target, force: job.force });
          if (result === "switching") break;
          if (result !== "busy") throw Error("invalid switch response");
        }
        await sleep(250);
      }
      setPhase(id, job, "switching");
      const deadline = Date.now() + 150000;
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
      job.error = String(err.message).slice(0, 200);
      setPhase(id, job, "failed");
    } finally {
      job.running = false;
      if (!closed) pool?.dispatch();
    }
  }
  function request(id, force = false) {
    const link = routes.get(id)?.link;
    const job = jobs.get(id);
    if (job?.running) {
      if (force === true) job.force = true;
    } else if (link?.version != null) {
      const next = { running: true, phase: "checking", force: force === true };
      jobs.set(id, next);
      void run(id, link, next);
    } else {
      throw Object.assign(Error(link ? "node needs a new base image" : "node offline"), { status: 409 });
    }
    return status(id);
  }
  async function poll() {
    const online = [...routes].filter(([, route]) => route.link?.version != null);
    if (!online.length) return;
    try {
      const res = await fetch(feed, { signal: AbortSignal.timeout(10000), redirect: "error" });
      if (!res.ok) throw Error("HTTP " + res.status);
      const version = Number(await res.text());
      if (!Number.isSafeInteger(version) || closed) return;
      for (const [id, route] of online) {
        if (route.link?.version < version && !jobs.get(id)?.running) request(id);
      }
    } catch (err) { console.warn("node release check", err.message); }
  }
  return { blocked, request, status, bind(p, onPhaseChange = null) { pool = p; onChange = typeof onPhaseChange === "function" ? onPhaseChange : null; },
    monitor() { timer = setInterval(poll, 300000); timer.unref(); },
    close() { closed = true; clearInterval(timer); },
  };
}
