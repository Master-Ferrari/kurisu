// Determine whether a session can claim a personal slot, a shared-pool slot,
// or must wait. Count only excess turns against the shared pool. When a total
// cap is tight, shared-pool headroom shrinks first and personal slots take
// priority over shared slots in the queue.
export function roomKind(session, running, limits, ceiling = Infinity) {
  const counts = new Map();
  let total = 0;
  for (const turn of running) {
    if (turn.nodeId !== session.nodeId || turn.engine !== session.engine) continue;
    counts.set(turn.owner, (counts.get(turn.owner) || 0) + 1);
    total++;
  }
  const maxTotal = limits?.total != null ? Math.min(ceiling, limits.total) : ceiling;
  if (total >= maxTotal) return null;
  if (!limits) return "personal";
  if ((counts.get(session.owner) || 0) < limits.personal) return "personal";
  let used = 0;
  for (const count of counts.values()) used += Math.max(0, count - limits.personal);
  return used < limits.shared ? "shared" : null;
}

export function hasRoom(session, running, limits, ceiling = Infinity) {
  return roomKind(session, running, limits, ceiling) !== null;
}

export function createTurnPool(available) {
  const running = new Map();
  const pending = [];

  function acquire(session) {
    running.set(session.key, session);
    return () => {
      running.delete(session.key);
      dispatch();
    };
  }

  function claim(session) {
    if (running.has(session.key) || isPending(session.key) || !available(session, running.values())) return null;
    return acquire(session);
  }

  function dispatch() {
    // Prefer personal slots over shared-pool slots when a total cap is tight,
    // skipping blocked accounts without losing FIFO order within each tier.
    for (const personalOnly of [true, false]) {
      for (let i = 0; i < pending.length;) {
        const job = pending[i];
        if (running.has(job.session.key)) { i++; continue; }
        const slot = available(job.session, running.values());
        if (!slot || (personalOnly && slot !== "personal")) { i++; continue; }
        const release = acquire(job.session);
        pending.splice(i, 1);
        job.signal.removeEventListener("abort", job.cancel);
        run(job, release).then(job.resolve, job.reject);
      }
    }
  }

  async function run(job, release) {
    try {
      return await job.start();
    } finally {
      release();
    }
  }

  function reserve(session, signal, start) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const job = { session, signal, start, resolve, reject, cancel() {
        pending.splice(pending.indexOf(job), 1);
        reject(signal.reason);
      } };
      signal.addEventListener("abort", job.cancel, { once: true });
      pending.push(job);
      dispatch();
    });
  }

  function busy(id) { return [...running.values()].filter(session => session.nodeId === id).length; }
  function isRunning(key) { return running.has(key); }
  function isPending(key) { return pending.some(job => job.session.key === key); }
  function canClaim(session) { return !running.has(session.key) && Boolean(available(session, running.values())); }
  return { claim, reserve, dispatch, busy, isRunning, isPending, canClaim };
}
