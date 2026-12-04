import { randomUUID } from "node:crypto";

export function createPcApprovals({ getRun, notify, timeoutMs = 75_000 }) {
  const executing = new Set();
  const pending = new Map();

  async function track(scope, device, command, execute) {
    const run = getRun(scope.sessionKey);
    if (!run?.approvalClient || run.owner !== scope.owner) return execute();
    const entry = { owner: run.owner, run, device, command };
    executing.add(entry);
    try {
      return await execute();
    } finally {
      executing.delete(entry);
      entry.finish?.("deny");
    }
  }

  // The native prompt supplies the actual command and device. Only relay a
  // prompt that corresponds unambiguously to a PC tool call in a live turn.
  async function route(owner, body, signal) {
    const matches = [...executing].filter(e =>
      e.owner === owner && e.device.deviceId === body.deviceId &&
      e.command === body.command && getRun(e.run.sessionKey) === e.run
    );
    if (matches.length !== 1) return { local: true };
    const entry = matches[0];
    if (entry.run.approvalClient === body.client) return { local: true };
    if (entry.finish || signal.aborted) return { decision: "deny" };

    const id = randomUUID();
    const prompt = {
      id, sessionKey: entry.run.sessionKey, deviceLabel: entry.device.deviceLabel,
      command: entry.command, root: String(body.root || "").slice(0, 1024),
      expiresAt: Date.now() + timeoutMs,
    };
    return new Promise(resolve => {
      const deny = () => finish("deny");
      const timer = setTimeout(deny, timeoutMs);
      const finish = decision => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", deny);
        resolve({ decision });
        notify(owner);
      };
      entry.finish = finish;
      pending.set(id, { entry, prompt });
      signal.addEventListener("abort", deny, { once: true });
      notify(owner);
    });
  }

  function forClient(item, owner, client) {
    return item && item.entry.owner === owner && item.entry.run.approvalClient === client &&
      getRun(item.entry.run.sessionKey) === item.entry.run && item.prompt.expiresAt > Date.now();
  }

  function list(owner, client) {
    return [...pending.values()].filter(item => forClient(item, owner, client)).map(item => item.prompt);
  }

  function answer(owner, { client, id, decision }) {
    const item = pending.get(id);
    if (!forClient(item, owner, client) || !["once", "deny"].includes(decision)) return false;
    item.entry.finish(decision);
    return true;
  }

  return { track, route, list, answer };
}
