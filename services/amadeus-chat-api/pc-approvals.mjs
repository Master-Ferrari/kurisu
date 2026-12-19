import { randomUUID } from "node:crypto";

export function createPcApprovals({
  getRun,
  isAutoApproved = null,
  notify,
  timeoutMs = 75_000,
  mcpTimeoutMs = 0,
  deliveryTimeoutMs = 20_000,
}) {
  const executing = new Set();
  const pending = new Map();

  async function track(scope, device, command, execute) {
    const run = getRun(scope.sessionKey);
    if (!run || run.owner !== scope.owner) return execute();
    const entry = { owner: run.owner, run, device, command, operationId: randomUUID().replaceAll("-", "") };
    executing.add(entry);
    try {
      const result = await execute(entry.operationId);
      // Older desktops use the same error string for every unapproved command.
      if (entry.failure && result?.error === "Пользователь отклонил выполнение команды.") {
        return { ...result, error: entry.failure };
      }
      return result;
    } finally {
      executing.delete(entry);
      entry.finish?.("deny", "unavailable");
    }
  }

  // The native prompt supplies the actual command and device. Only match a
  // prompt that corresponds unambiguously to a PC tool call in a live turn.
  function findEntry(owner, body) {
    // Older desktops generate a fresh 16-hex prompt ID locally. Never fall
    // back to matching the command text for a new, stale operation ID.
    const legacy = !body.requestId || /^[a-f0-9]{16}$/.test(body.requestId);
    const matches = [...executing].filter(e =>
      (legacy || e.operationId === body.requestId) &&
      e.owner === owner && e.device.deviceId === body.deviceId &&
      e.command === body.command && getRun(e.run.sessionKey) === e.run
    );
    return matches.length === 1 ? matches[0] : null;
  }

  function isEntryAutoApproved(entry) {
    return Boolean(entry && typeof isAutoApproved === "function" && isAutoApproved(entry.run.sessionKey));
  }

  function destination(owner, body) {
    const entry = findEntry(owner, body);
    if (!entry || isEntryAutoApproved(entry)) return null;
    if (!entry.run.approvalClient || entry.run.approvalClient === body.client) return null;
    return entry;
  }

  function locate(owner, body) {
    const entry = findEntry(owner, body);
    if (isEntryAutoApproved(entry)) return { decision: "once", autoApproved: true };
    if (entry && entry.run.approvalClient && entry.run.approvalClient !== body.client) {
      return { local: false, sessionKey: entry.run.sessionKey };
    }
    return { local: true, ...(entry ? { sessionKey: entry.run.sessionKey } : {}) };
  }

  async function route(owner, body, signal) {
    const matched = findEntry(owner, body);
    if (isEntryAutoApproved(matched)) return { decision: "once", autoApproved: true };
    const entry = destination(owner, body);
    if (!entry) {
      return body.remoteOnly
        ? { decision: "deny", reason: "unavailable" }
        : { local: true };
    }
    if (entry.finish || signal?.aborted) return { decision: "deny", reason: "unavailable" };

    const id = randomUUID();
    const prompt = {
      id, sessionKey: entry.run.sessionKey, deviceLabel: entry.device.deviceLabel,
      command: entry.command, root: String(body.root || "").slice(0, 1024),
      expiresAt: Date.now() + timeoutMs,
    };
    return waitForDecision(entry, prompt, signal);
  }

  // MCP selection always requires an explicit decision, even in auto-approved chats.
  function requestMcp(run, name, command, signal) {
    const client = run.mcpApprovalClient || run.approvalClient;
    if (!client || getRun(run.sessionKey) !== run || signal?.aborted) {
      return { decision: "deny", reason: "unavailable" };
    }
    for (const item of pending.values()) {
      if (item.prompt.kind === "mcp" && item.entry.run === run) {
        return { decision: "deny", reason: "already_pending" };
      }
    }
    const limitMs = Number.isFinite(mcpTimeoutMs) && mcpTimeoutMs > 0 ? mcpTimeoutMs : 0;
    return waitForDecision({ owner: run.owner, run, client }, {
      id: randomUUID(), kind: "mcp", name, command, sessionKey: run.sessionKey,
      onceOnly: true, expiresAt: limitMs ? Date.now() + limitMs : null,
    }, signal, limitMs);
  }

  function waitForDecision(entry, prompt, signal, limitMs = timeoutMs) {
    const { owner } = entry;
    const { id } = prompt;
    return new Promise(resolve => {
      let deliveryTimer;
      const deny = () => finish("deny", "unavailable");
      const hasTimeout = Number.isFinite(limitMs) && limitMs > 0;
      const timer = hasTimeout ? setTimeout(() => finish("deny", "expired"), limitMs) : null;
      const finish = (decision, reason) => {
        if (!pending.delete(id)) return;
        if (timer) clearTimeout(timer);
        clearTimeout(deliveryTimer);
        signal?.removeEventListener("abort", deny);
        if (reason) {
          entry.failure = reason === "expired"
            ? "Истекло время ожидания подтверждения команды."
            : "Связь с окном подтверждения потеряна.";
          resolve({ decision, reason });
        } else if (decision === "local") {
          resolve({ local: true, onceOnly: true });
        } else {
          resolve({ decision });
        }
        notify(owner);
      };
      entry.finish = finish;
      const item = { entry, prompt, fetched: false };
      pending.set(id, item);
      if (entry.delivery) {
        deliveryTimer = setTimeout(() => {
          if (!item.fetched) finish("local");
        }, deliveryTimeoutMs);
      }
      signal?.addEventListener("abort", deny, { once: true });
      notify(owner);
    });
  }

  // The desktop polls with its native prompt ID. A retry after a lost HTTP
  // reply must see the same decision, including an explicit rejection.
  function dispatch(owner, body) {
    const matched = findEntry(owner, body);
    if (isEntryAutoApproved(matched)) return { decision: "once", autoApproved: true };
    const entry = destination(owner, body);
    if (!entry || !/^(?:[a-f0-9]{16}){1,2}$/.test(body.requestId || "")) return { decision: "deny", reason: "unavailable" };
    if (!entry.delivery && !entry.finish) {
      const delivery = { id: body.requestId, client: body.client, reply: { pending: true } };
      entry.delivery = delivery;
      route(owner, { ...body, remoteOnly: true }).then(reply => { delivery.reply = reply; },
        () => { delivery.reply = { decision: "deny", reason: "unavailable" }; });
    }
    const d = entry.delivery;
    return d?.id === body.requestId && d.client === body.client ? d.reply : { decision: "deny", reason: "unavailable" };
  }

  function status(owner, body) {
    for (const entry of executing) {
      const d = entry.delivery;
      if (d && entry.owner === owner && entry.device.deviceId === body.deviceId &&
          d.client === body.client && d.id === body.requestId && getRun(entry.run.sessionKey) === entry.run) return d.reply;
    }
    return { decision: "deny", reason: "unavailable" };
  }

  function forClient(item, owner, client) {
    return item && item.entry.owner === owner && (item.entry.client || item.entry.run.approvalClient) === client &&
      getRun(item.entry.run.sessionKey) === item.entry.run &&
      (item.prompt.expiresAt == null || item.prompt.expiresAt > Date.now());
  }

  function list(owner, client) {
    return [...pending.values()].filter(item => forClient(item, owner, client)).map(item => {
      item.fetched = true;
      return item.prompt;
    });
  }

  function answer(owner, { client, id, decision }) {
    const item = pending.get(id);
    if (!forClient(item, owner, client) || !["once", "deny"].includes(decision)) return false;
    item.entry.finish(decision);
    return true;
  }

  return { track, locate, dispatch, status, route, requestMcp, list, answer };
}
