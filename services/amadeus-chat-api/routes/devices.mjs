import { DESKTOP_LATEST_VERSION, readJsonBody, sendJson } from "./helpers.mjs";

export function createPilotSnapshotCache({ pilot, clock, ttlMs = 3000 }) {
  const cache = new Map();
  return {
    async get(owner, { force = false } = {}) {
      const now = clock();
      const hit = cache.get(owner);
      if (!force && hit && now - hit.at < ttlMs) return hit;
      const [d, b] = await Promise.all([
        pilot({ action: "devices", user: owner }, 2500).catch(() => null),
        pilot({ action: "bindings", user: owner }, 2500).catch(() => null),
      ]);
      const snap = { at: now, d, b };
      cache.set(owner, snap);
      return snap;
    },
    invalidate(owner) {
      if (owner) cache.delete(owner);
      else cache.clear();
    },
  };
}

export function buildUnifiedDevicesList(d, b) {
  const rawOnline = Array.isArray(d?.devices) ? d.devices : [];
  const rawPaired = Array.isArray(b?.bindings) ? b.bindings : [];

  const activeDevices = rawOnline.map((x) => ({
    id: String(x.id || ""),
    bindingId: String(x.binding || ""),
    shortId: String(x.id || "").slice(0, 8),
    label: String(x.label || "").trim() || "ПК",
    folderName: x.shares?.[0]?.name || "",
  }));

  const pairedDevices = rawPaired.map((x) => ({
    id: String(x.id || ""),
    label: String(x.label || "").trim() || "ПК",
  }));

  const onlineByBinding = new Map();
  const matchedOnlineIds = new Set();
  for (const on of activeDevices) {
    if (on.bindingId) onlineByBinding.set(on.bindingId, on);
  }

  const devices = [];
  for (const p of pairedDevices) {
    let on = onlineByBinding.get(p.id) || null;
    if (!on) {
      on = activeDevices.find((x) => !x.bindingId && !matchedOnlineIds.has(x.id) && x.label === p.label) || null;
    }
    if (on) matchedOnlineIds.add(on.id);
    devices.push({
      bindingId: p.id,
      deviceId: on?.id || "",
      shortId: (on?.shortId || p.id.slice(0, 8)),
      label: (on?.label && on.label !== "ПК" ? on.label : p.label) || "ПК",
      online: Boolean(on),
      folderName: on?.folderName || "",
    });
  }

  for (const on of activeDevices) {
    if (matchedOnlineIds.has(on.id)) continue;
    if (on.bindingId && devices.some((x) => x.bindingId === on.bindingId)) continue;
    devices.push({
      bindingId: on.bindingId || on.id,
      deviceId: on.id,
      shortId: on.shortId,
      label: on.label || "ПК",
      online: true,
      folderName: on.folderName || "",
    });
  }

  devices.sort((a, bItem) => Number(bItem.online) - Number(a.online) || a.label.localeCompare(bItem.label));

  const primary = activeDevices[0] || null;
  const folder = primary
    ? {
        connected: true,
        name: primary.folderName || "project",
        deviceId: primary.id,
        bindingId: primary.bindingId,
        deviceShortId: primary.shortId,
        deviceLabel: primary.label,
      }
    : { connected: false };

  return { folder, activeDevices, pairedDevices, devices };
}

export async function handleDeviceAndMetaRoutes({
  req,
  res,
  pathname,
  urlObj,
  owner,
  agentId,
  openclawConfig,
  gateway,
  adminService,
  agyBackend,
  storageArtifacts,
  pilot,
  pilotCache,
  modelsCacheRef,
  resolveOwnerUsername,
}) {
  // GET /app/api/me
  if (req.method === "GET" && pathname === "/app/api/me") {
    const force = urlObj.searchParams.get("refresh") === "1";
    const [snap, username] = await Promise.all([
      pilotCache.get(owner, { force }),
      resolveOwnerUsername(owner),
    ]);
    const { folder, activeDevices, pairedDevices, devices } = buildUnifiedDevicesList(snap.d, snap.b);
    sendJson(res, 200, {
      owner,
      username,
      agentId,
      role: agentId === "admin" ? "admin" : "user",
      agyEnabled: adminService.hasAgyAccess(owner),
      agyInstalled: agyBackend.isInstalled(),
      desktopLatestVersion: DESKTOP_LATEST_VERSION,
      folder,
      activeDevices,
      pairedDevices,
      devices,
      thinkingDefault: openclawConfig?.agents?.defaults?.thinkingDefault || "medium",
    });
    return true;
  }

  // GET /app/api/limits (Codex quota + AGY quota + 7-day personal usage summary)
  if (req.method === "GET" && pathname === "/app/api/limits") {
    const refresh = urlObj.searchParams.get("refresh") === "1";
    const agyEnabled = adminService.hasAgyAccess(owner);
    const [codexRaw, agyRes, storageUsage] = await Promise.all([
      gateway.request("usage.status", {}, 10_000).catch((err) => ({ _error: err?.message || "Недоступно" })),
      agyEnabled
        ? agyBackend.getUsage({ force: refresh })
        : Promise.resolve({ ok: false, items: [], updatedAt: Date.now() }),
      Promise.resolve()
        .then(() => storageArtifacts.getUsage(owner))
        .catch(() => ({ usedBytes: 0, quotaBytes: 2 * 1024 * 1024 * 1024 })),
    ]);
    const since7d = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const ocUsage = adminService.getOwnerUsage(owner, { sinceMs: since7d });
    const agyStats = agyEnabled
      ? agyBackend.getOwnerStats(owner, { sinceMs: since7d })
      : { sessionsCount: 0, messagesCount: 0, lastActiveAt: 0 };

    let codex = { ok: false, updatedAt: Date.now(), providers: [], error: "" };
    if (codexRaw && !codexRaw._error && Array.isArray(codexRaw.providers)) {
      codex = {
        ok: true,
        updatedAt: Number(codexRaw.updatedAt || Date.now()),
        providers: codexRaw.providers.map((p) => ({
          provider: String(p.provider || ""),
          displayName: String(p.displayName || p.provider || "Codex"),
          plan: String(p.plan || ""),
          windows: Array.isArray(p.windows)
            ? p.windows.map((w) => {
                const used = Math.max(0, Math.min(100, Math.round(Number(w.usedPercent ?? 0))));
                return {
                  label: String(w.label || ""),
                  usedPercent: used,
                  remainingPercent: 100 - used,
                  resetAt: Number(w.resetAt || 0),
                };
              })
            : [],
        })),
      };
    } else {
      codex.error = String(codexRaw?._error || "Не удалось получить лимиты Codex");
    }

    sendJson(res, 200, {
      updatedAt: Date.now(),
      codex,
      agy: {
        enabled: agyEnabled,
        ok: Boolean(agyRes?.ok),
        updatedAt: Number(agyRes?.updatedAt || Date.now()),
        items: Array.isArray(agyRes?.items) ? agyRes.items : [],
        ...(agyRes?.error ? { error: agyRes.error } : {}),
      },
      personal: {
        totalTokens: Number(ocUsage.totalTokens || 0),
        inputTokens: Number(ocUsage.inputTokens || 0),
        outputTokens: Number(ocUsage.outputTokens || 0),
        sessionsCount: Number(ocUsage.sessionsCount || 0),
        messagesCount: Number(ocUsage.messagesCount || 0),
        agySessionsCount: Number(agyStats.sessionsCount || 0),
        agyMessagesCount: Number(agyStats.messagesCount || 0),
        lastActiveAt: Math.max(Number(ocUsage.lastActiveAt || 0), Number(agyStats.lastActiveAt || 0)),
        storageUsedBytes: Number(storageUsage?.usedBytes || 0),
        storageQuotaBytes: Number(storageUsage?.quotaBytes || 2 * 1024 * 1024 * 1024),
      },
    });
    return true;
  }

  // GET /app/api/devices/pending
  if (req.method === "GET" && pathname === "/app/api/devices/pending") {
    try {
      const r = await pilot({ action: "pending", user: owner }, 25000);
      sendJson(res, 200, { requests: Array.isArray(r?.requests) ? r.requests : [] });
    } catch {
      sendJson(res, 200, { requests: [] });
    }
    return true;
  }

  // POST /app/api/devices/approve
  if (req.method === "POST" && pathname === "/app/api/devices/approve") {
    const body = await readJsonBody(req);
    const id = String(body.id || "");
    const topic = Number(body.topic ?? 0);
    if (!id || !Number.isSafeInteger(topic) || topic < 0) {
      sendJson(res, 400, { error: "Invalid pairing request id/topic" });
      return true;
    }
    const r = await pilot({ action: "approve", user: owner, id, topic });
    pilotCache.invalidate(owner);
    if (r?.error) {
      sendJson(res, 400, { error: r.error });
      return true;
    }
    sendJson(res, 200, { ok: true, binding: r?.binding });
    return true;
  }

  // POST /app/api/devices/deny
  if (req.method === "POST" && pathname === "/app/api/devices/deny") {
    const body = await readJsonBody(req);
    const id = String(body.id || "");
    const topic = Number(body.topic ?? 0);
    if (!id || !Number.isSafeInteger(topic) || topic < 0) {
      sendJson(res, 400, { error: "Invalid pairing request id/topic" });
      return true;
    }
    const r = await pilot({ action: "deny", user: owner, id, topic });
    pilotCache.invalidate(owner);
    if (r?.error) {
      sendJson(res, 400, { error: r.error });
      return true;
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  // GET /app/api/models
  if (req.method === "GET" && pathname === "/app/api/models") {
    const now = Date.now();
    if (!modelsCacheRef.models.length || now - modelsCacheRef.at > 60_000) {
      try {
        const resModels = await gateway.request("models.list", {});
        const raw = Array.isArray(resModels?.models) ? resModels.models : [];
        modelsCacheRef.at = now;
        modelsCacheRef.models = raw
          .filter((m) => m && m.id && !String(m.id).includes("-healthcare"))
          .map((m) => ({
            id: m.provider ? `${m.provider}/${m.id}` : String(m.id),
            shortId: String(m.id),
            name: String(m.name || m.id),
            provider: String(m.provider || ""),
            reasoning: Boolean(m.reasoning),
            thinkingOptions: Array.isArray(m.thinkingLevels)
              ? m.thinkingLevels.map((x) => (typeof x === "string" ? x : x?.id)).filter(Boolean)
              : m.reasoning
                ? ["low", "medium", "high", "xhigh", "max", "ultra"]
                : [],
          }));
      } catch {}
    }
    let allModels = [...modelsCacheRef.models];
    let agyAuthenticated = false;
    if (adminService.hasAgyAccess(owner)) {
      const agyRes = await agyBackend.listModels().catch(() => ({ models: [], authenticated: false }));
      agyAuthenticated = Boolean(agyRes.authenticated);
      allModels = [...allModels, ...(agyRes.models || [])];
    }
    sendJson(res, 200, {
      defaultModel: openclawConfig?.agents?.defaults?.model?.primary || "",
      agyAuthenticated,
      models: allModels,
    });
    return true;
  }

  return false;
}
