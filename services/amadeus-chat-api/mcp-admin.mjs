import { randomUUID } from "node:crypto";

const TTL_MS = 60_000;
const CLIENT_ID_RE = /^[\w-]{1,80}$/;
const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function cleanStr(val, max = 120) {
  return typeof val === "string" ? val.trim().slice(0, max) : "";
}

function cleanUuid(val) {
  const s = cleanStr(val, 64);
  return UUID_RE.test(s) ? s : "";
}

function normLabel(val) {
  return String(val || "").trim().toLowerCase();
}

export function createMcpAdmin({ eventBus, clock = Date.now } = {}) {
  // Active Amadeus Desktop frontends register a short-lived lease so the built-in
  // `mcp` server can read/configure/test local MCP servers on the user's PC(s)
  // without exposing secrets over SSE.
  const bridges = new Map();

  function remove(entry) {
    if (!entry) return;
    bridges.delete(entry.key);
    for (const call of entry.calls.values()) {
      call.finish({ error: "десктоп-клиент отключился" });
    }
  }

  function sweep() {
    const now = clock();
    for (const entry of bridges.values()) {
      if (now - entry.seen > TTL_MS) remove(entry);
    }
  }

  const interval = setInterval(sweep, TTL_MS);
  interval.unref?.();

  function forOwner(owner) {
    sweep();
    const ownerStr = String(owner || "");
    return [...bridges.values()].filter((b) => b.owner === ownerStr);
  }

  function summarize(b) {
    return {
      clientId: b.clientId,
      bindingId: b.bindingId,
      deviceId: b.deviceId,
      deviceLabel: b.deviceLabel,
      platform: b.platform,
    };
  }

  function api(owner, req) {
    const ownerStr = String(owner || "");
    if (!ownerStr || String(req?.owner || "") !== ownerStr) {
      fail("сменился аккаунт", 403);
    }
    sweep();
    const action = String(req?.action || "").trim();
    if (action === "register") {
      const clientId = cleanStr(req.clientId, 80);
      if (!CLIENT_ID_RE.test(clientId)) fail("неверный clientId");
      const all = forOwner(ownerStr);
      const prev = all.find((b) => b.clientId === clientId);
      if (prev) remove(prev);
      else if (all.length >= 32) fail("слишком много подключённых клиентов");
      const key = randomUUID();
      const entry = {
        key,
        owner: ownerStr,
        clientId,
        bindingId: cleanUuid(req.bindingId),
        deviceId: cleanUuid(req.deviceId),
        deviceLabel: cleanStr(req.deviceLabel, 96),
        platform: cleanStr(req.platform, 32).toLowerCase(),
        seen: clock(),
        calls: new Map(),
      };
      bridges.set(key, entry);
      return { key };
    }

    const key = cleanStr(req?.key, 80);
    const entry = bridges.get(key);
    if (!entry || entry.owner !== ownerStr) fail("регистрация истекла", 410);

    if (action === "unregister") {
      remove(entry);
      return { ok: true };
    }

    entry.seen = clock();
    if (req.bindingId !== undefined) entry.bindingId = cleanUuid(req.bindingId);
    if (req.deviceId !== undefined) entry.deviceId = cleanUuid(req.deviceId);
    if (req.deviceLabel !== undefined) entry.deviceLabel = cleanStr(req.deviceLabel, 96);
    if (req.platform !== undefined) entry.platform = cleanStr(req.platform, 32).toLowerCase();

    if (action === "update") {
      return { ok: true };
    }

    if (action === "poll") {
      const calls = [];
      for (const call of entry.calls.values()) {
        if (!call.sent) {
          call.sent = true;
          calls.push(call.payload);
        }
      }
      return { calls };
    }

    if (action === "reply") {
      const callId = cleanStr(req.callId, 80);
      const call = entry.calls.get(callId);
      if (!call?.sent) fail("вызов завершён", 410);
      call.finish({ result: req.result, error: req.error });
      return { ok: true };
    }

    fail("неизвестная команда mcp-admin");
  }

  function listBridges(owner) {
    return forOwner(owner).map(summarize);
  }

  function resolveBridge(owner, { device = "", preferredClientId = "", numberedDevices = [] } = {}) {
    const list = forOwner(owner);
    const devSpec = cleanStr(device, 120);
    if (!list.length) {
      return {
        ok: false,
        error: "Нет открытого десктоп-клиента Amadeus в сети. Открой приложение Amadeus на нужном ПК.",
        bridges: [],
      };
    }

    const matchByDeviceObj = (devObj) => {
      if (!devObj) return null;
      return (
        (devObj.bindingId && list.find((b) => b.bindingId && b.bindingId === devObj.bindingId)) ||
        (devObj.deviceId && list.find((b) => b.deviceId && b.deviceId === devObj.deviceId)) ||
        (devObj.label && list.find((b) => b.deviceLabel && normLabel(b.deviceLabel) === normLabel(devObj.label))) ||
        null
      );
    };

    if (devSpec) {
      const low = devSpec.toLowerCase();
      // Match pcN / пкN via numberedDevices
      const numMatch = /^(?:пк|pc)\s*(\d+)$/i.exec(low);
      if (numMatch && Array.isArray(numberedDevices) && numberedDevices.length) {
        const num = Number(numMatch[1]);
        const devObj = numberedDevices.find((d) => Number(d?.number) === num);
        if (!devObj) {
          return { ok: false, error: `Устройство «${devSpec}» не найдено.`, bridges: list.map(summarize) };
        }
        const hit = matchByDeviceObj(devObj);
        if (hit) return { ok: true, bridge: hit };
        return {
          ok: false,
          error: `Десктоп-приложение Amadeus на ${devSpec} (${devObj.label || "ПК"}) сейчас не открыто или не в сети.`,
          bridges: list.map(summarize),
        };
      }
      // Direct match by clientId / bindingId / deviceId / deviceLabel
      const exact =
        list.find((b) => b.clientId === devSpec) ||
        list.find((b) => b.bindingId && b.bindingId.toLowerCase() === low) ||
        list.find((b) => b.deviceId && b.deviceId.toLowerCase() === low) ||
        list.find((b) => b.deviceLabel && normLabel(b.deviceLabel) === low) ||
        list.find((b) => b.deviceLabel && normLabel(b.deviceLabel).includes(low));
      if (exact) return { ok: true, bridge: exact };

      // Also check numberedDevices by bindingId/deviceId/label to give a helpful message
      if (Array.isArray(numberedDevices) && numberedDevices.length) {
        const devObj = numberedDevices.find(
          (d) =>
            (d.bindingId && d.bindingId.toLowerCase() === low) ||
            (d.deviceId && d.deviceId.toLowerCase() === low) ||
            (d.label && normLabel(d.label) === low)
        );
        if (devObj) {
          const hit = matchByDeviceObj(devObj);
          if (hit) return { ok: true, bridge: hit };
          return {
            ok: false,
            error: `Десктоп-приложение Amadeus на ${devObj.number ? `пк${devObj.number} (${devObj.label})` : devObj.label} сейчас не открыто или не в сети.`,
            bridges: list.map(summarize),
          };
        }
      }
      return {
        ok: false,
        error: `Десктоп-клиент «${devSpec}» не найден среди подключённых. Вызови list_local_mcps для списка устройств.`,
        bridges: list.map(summarize),
      };
    }

    if (preferredClientId) {
      const pref = list.find((b) => b.clientId === preferredClientId);
      if (pref) return { ok: true, bridge: pref };
    }

    if (list.length === 1) {
      return { ok: true, bridge: list[0] };
    }

    return {
      ok: false,
      error: "Открыто несколько десктоп-клиентов Amadeus. Укажи параметр device (например «пк1», имя ПК или bindingId).",
      bridges: list.map(summarize),
    };
  }

  async function invoke(bridge, op, params = {}, { timeoutMs = 25_000, signal = null } = {}) {
    if (!bridge || !bridges.has(bridge.key)) {
      return { ok: false, error: "Десктоп-клиент отключился" };
    }
    if (bridge.calls.size >= 16) {
      return { ok: false, error: "Десктоп-клиент занят другими MCP-операциями, повтори чуть позже" };
    }
    if (signal?.aborted) {
      return { ok: false, error: "Запрос отменён" };
    }
    const callId = randomUUID();
    const reply = await new Promise((resolve) => {
      let settled = false;
      const call = {
        sent: false,
        payload: { callId, op, params: params && typeof params === "object" ? params : {} },
        finish(val) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener?.("abort", onAbort);
          bridge.calls.delete(callId);
          resolve(val);
        },
      };
      const onAbort = () => call.finish({ error: "Запрос отменён" });
      const timer = setTimeout(
        () => call.finish({ error: `Десктоп-клиент не ответил за ${Math.round(timeoutMs / 1000)} сек` }),
        timeoutMs
      );
      timer.unref?.();
      signal?.addEventListener?.("abort", onAbort, { once: true });
      bridge.calls.set(callId, call);
      // SSE wake carries no arguments or credentials.
      eventBus?.broadcast?.(bridge.owner, "mcp-admin", {
        action: "wake",
        targetClientId: bridge.clientId,
      });
    });

    if (reply?.error) {
      return { ok: false, error: String(reply.error) };
    }
    return { ok: true, data: reply?.result };
  }

  return {
    api,
    listBridges,
    resolveBridge,
    invoke,
    shutdown() {
      clearInterval(interval);
      for (const entry of [...bridges.values()]) remove(entry);
    },
  };
}
