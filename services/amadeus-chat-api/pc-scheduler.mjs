// One scheduler per Core proxy. Reserve every resource together: two opposite
// transfers must never hold one device while waiting for the other.
export function createPcScheduler() {
  const usage = new Map();
  const queues = new Map();
  let waiting = 0;

  function drain() {
    for (;;) {
      let chosen;
      for (const [session, queue] of queues) {
        // Skip unavailable devices without stalling unrelated work in this chat.
        const index = queue.findIndex(job => job.resources.every(
          ([key, limit, units = 1]) => (usage.get(key) || 0) + units <= limit
        ));
        if (index < 0) continue;
        chosen = queue.splice(index, 1)[0];
        queues.delete(session);
        if (queue.length) queues.set(session, queue); // round robin
        break;
      }
      if (!chosen) return;
      waiting--;
      chosen.start();
    }
  }

  return function schedule(session, resources, signal, run) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const queue = queues.get(session) || [];
      if (queue.length >= 64 || waiting >= 512) throw new Error("PC operation queue full");
      const cancel = () => {
        queue.splice(queue.indexOf(job), 1);
        waiting--;
        if (!queue.length) queues.delete(session);
        reject(signal.reason);
      };
      const job = {
        resources,
        start() {
          signal?.removeEventListener("abort", cancel);
          for (const [key, , units = 1] of job.resources) usage.set(key, (usage.get(key) || 0) + units);
          Promise.resolve().then(() => {
            signal?.throwIfAborted();
            return run();
          }).finally(() => {
            for (const [key, , units = 1] of job.resources) {
              const left = usage.get(key) - units;
              if (left) usage.set(key, left);
              else usage.delete(key);
            }
            drain();
          }).then(resolve, reject);
        },
      };
      queue.push(job);
      waiting++;
      queues.set(session, queue);
      signal?.addEventListener("abort", cancel, { once: true });
      drain();
    });
  };
}
