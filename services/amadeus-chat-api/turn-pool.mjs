// Count only excess turns against the shared pool. When a personal turn
// finishes, another turn of that account automatically takes its place.
export function hasRoom(session, running, limits, ceiling = Infinity) {
  const counts = new Map();
  let total = 0;
  for (const turn of running) {
    if (turn.nodeId !== session.nodeId || turn.engine !== session.engine) continue;
    counts.set(turn.owner, (counts.get(turn.owner) || 0) + 1);
    total++;
  }
  if (total >= ceiling) return false;
  if (!limits || (counts.get(session.owner) || 0) < limits.personal) return true;
  let used = 0;
  for (const count of counts.values()) used += Math.max(0, count - limits.personal);
  return used < limits.shared;
}

export function createTurnPool(available) {
  const running = new Map();
  const pending = [];

  function claim(session) {
    if (running.has(session.key) || !available(session, running.values())) return null;
    running.set(session.key, session);
    return () => {
      running.delete(session.key);
      dispatch();
    };
  }

  function dispatch() {
    // Skip blocked accounts without losing FIFO order among eligible tickets.
    for (let i = 0; i < pending.length;) {
      const job = pending[i];
      const release = claim(job.session);
      if (!release) { i++; continue; }
      pending.splice(i, 1);
      job.signal.removeEventListener("abort", job.cancel);
      run(job, release).then(job.resolve, job.reject);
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
