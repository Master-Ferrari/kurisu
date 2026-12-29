export const API_TRANSIENT_STATUSES = new Set([502, 503, 504]);
export const API_RETRY_DELAYS_MS = [400, 800, 1200, 1600];

export function makeClientMessageId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "");
  }
  return `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

// Per-window approval key sent only in authenticated HTTP calls, never in SSE or chat history.
export function getApprovalClient(storage = typeof sessionStorage !== "undefined" ? sessionStorage : null) {
  const create = () => {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
    }
    return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(32, "0").slice(0, 32);
  };
  try {
    const saved = storage?.getItem?.("amadeus.approvalClient");
    if (/^[a-f0-9]{32}$/.test(saved || "")) return saved;
    const key = create();
    storage?.setItem?.("amadeus.approvalClient", key);
    return key;
  } catch {
    return create();
  }
}

export function createApiClient({
  fetchImpl = typeof fetch === "function" ? fetch.bind(globalThis) : null,
  baseUrl = "",
  credentials = "include",
  onFailure = null,
  retryDelays = API_RETRY_DELAYS_MS,
} = {}) {
  const resolveUrl = (url) => (baseUrl && typeof url === "string" && url.startsWith("/") ? baseUrl + url : url);

  return async function api(url, opts = {}) {
    if (typeof fetchImpl !== "function") {
      throw new Error("fetch недоступен в этом окружении");
    }
    const { retryOnTransient, ...fetchOpts } = opts;
    const method = String(fetchOpts.method || "GET").toUpperCase();
    const canRetry = retryOnTransient !== undefined ? Boolean(retryOnTransient) : method === "GET" || method === "HEAD";
    const maxAttempts = canRetry ? retryDelays.length + 1 : 1;
    const targetUrl = resolveUrl(url);

    const clientTz = (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
      } catch {
        return "";
      }
    })();
    const defaultHeaders = {
      "Content-Type": "application/json",
      ...(clientTz ? { "X-Amadeus-Timezone": clientTz } : {}),
    };
    const { headers: customHeaders, ...restFetchOpts } = fetchOpts;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let res;
      try {
        res = await fetchImpl(targetUrl, {
          credentials,
          ...restFetchOpts,
          headers: { ...defaultHeaders, ...(customHeaders || {}) },
        });
      } catch (error) {
        if (error?.name === "AbortError" || attempt >= maxAttempts - 1 || fetchOpts.signal?.aborted) {
          if (error?.name !== "AbortError") onFailure?.(url, 0, error);
          throw error;
        }
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
        continue;
      }

      if (API_TRANSIENT_STATUSES.has(res.status) && attempt < maxAttempts - 1 && !fetchOpts.signal?.aborted) {
        await new Promise((r) => setTimeout(r, retryDelays[attempt]));
        continue;
      }

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        onFailure?.(url, res.status, data);
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    }
  };
}

export const SSE_EVENT_TYPES = Object.freeze([
  "hello",
  "sessions",
  "history",
  "stream",
  "projects",
  "devices",
  "pc-approval",
  "plugins",
  "clients",
  "nodes",
  "subagents",
  "waits",
  "events",
  "limits",
  "snapshots",
  "artifacts",
  "console",
]);

export function createEventStream({
  baseUrl = "",
  eventTypes = SSE_EVENT_TYPES,
  getLastSeq = () => 0,
  setLastSeq = () => {},
  onEvent = () => {},
  onStatus = () => {},
  EventSourceImpl = typeof EventSource === "function" ? EventSource : null,
} = {}) {
  let es = null;
  let reconnectTimer = null;
  let backoffMs = 1000;
  let closed = true;
  const listeners = new Map();

  function emit(type, payload) {
    onEvent(type, payload);
    const set = listeners.get(type);
    if (set) {
      for (const fn of set) {
        try { fn(payload); } catch {}
      }
    }
    const wildcard = listeners.get("*");
    if (wildcard) {
      for (const fn of wildcard) {
        try { fn(type, payload); } catch {}
      }
    }
  }

  function connect() {
    if (typeof EventSourceImpl !== "function") {
      onStatus("unsupported");
      return;
    }
    closed = false;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (es) {
      try { es.close(); } catch {}
      es = null;
    }
    const seq = Number(getLastSeq() || 0);
    const path = seq > 0 ? `/app/api/events?afterSeq=${encodeURIComponent(seq)}` : "/app/api/events";
    const url = baseUrl ? baseUrl + path : path;
    onStatus("connecting");
    const next = new EventSourceImpl(url, { withCredentials: true });
    es = next;

    next.onopen = () => {
      if (es !== next) return;
      backoffMs = 1000;
      onStatus("open");
    };

    const handleRaw = (type) => (ev) => {
      if (es !== next) return;
      if (ev?.lastEventId) {
        const parsedSeq = Number(ev.lastEventId);
        if (Number.isFinite(parsedSeq) && parsedSeq > Number(getLastSeq() || 0)) {
          setLastSeq(parsedSeq);
        }
      }
      let data = {};
      if (typeof ev?.data === "string" && ev.data) {
        try { data = JSON.parse(ev.data); } catch { data = { raw: ev.data }; }
      }
      emit(type, data);
    };

    for (const type of eventTypes) {
      next.addEventListener(type, handleRaw(type));
    }

    next.onerror = () => {
      if (es !== next) return;
      try { next.close(); } catch {}
      es = null;
      if (closed) return;
      onStatus("reconnecting");
      const delay = backoffMs;
      backoffMs = Math.min(15000, Math.round(backoffMs * 1.6));
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!closed) connect();
      }, delay);
    };
  }

  function disconnect() {
    closed = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (es) {
      try { es.close(); } catch {}
      es = null;
    }
    onStatus("closed");
  }

  function on(type, fn) {
    if (typeof fn !== "function") return () => {};
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    set.add(fn);
    return () => set.delete(fn);
  }

  return { connect, disconnect, on };
}

export function detectNativeBridge(win = typeof window !== "undefined" ? window : null) {
  if (!win) return { isDesktop: false, isIos: false, isAndroid: false, isMobile: false, desktop: null };
  const desktop = win.go?.main?.App || null;
  const isIos = Boolean(win.webkit?.messageHandlers?.amadeusIos) || /\bAmadeusIOS\//i.test(win.navigator?.userAgent || "");
  const isAndroid = Boolean(win.AmadeusAndroid) || /\bAmadeusAndroid\//i.test(win.navigator?.userAgent || "");
  return {
    isDesktop: Boolean(desktop),
    isIos,
    isAndroid,
    isMobile: isIos || isAndroid,
    desktop,
  };
}
