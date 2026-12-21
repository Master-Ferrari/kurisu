import { CLIENT_PROTOCOL_VERSION, CLIENT_SDK_VERSION, OFFICIAL_CLIENT_VERSION, WEB_VERSION } from "./version.js";
import {
  API_RETRY_DELAYS_MS,
  API_TRANSIENT_STATUSES,
  SSE_EVENT_TYPES,
  createApiClient,
  createEventStream,
  detectNativeBridge,
  getApprovalClient,
  makeClientMessageId,
} from "./transport.js";

export {
  API_RETRY_DELAYS_MS,
  API_TRANSIENT_STATUSES,
  CLIENT_PROTOCOL_VERSION,
  CLIENT_SDK_VERSION,
  OFFICIAL_CLIENT_VERSION,
  WEB_VERSION,
  SSE_EVENT_TYPES,
  createApiClient,
  createEventStream,
  detectNativeBridge,
  getApprovalClient,
  makeClientMessageId,
};

function qs(params = {}) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
}

/**
 * High-level Amadeus Core transport client shared by the official FrameMono UI
 * and alternative web clients. Keeps network protocol, retries, SSE streaming,
 * and approval keys cleanly separated from presentation.
 */
export function createAmadeusClient(options = {}) {
  const {
    baseUrl = "",
    fetchImpl,
    credentials = "include",
    onFailure = null,
    EventSourceImpl,
    storage,
  } = options;

  const request = createApiClient({ fetchImpl, baseUrl, credentials, onFailure });
  const approvalClient = getApprovalClient(storage);
  let lastSeq = 0;

  const post = (url, body, opts = {}) =>
    request(url, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
      ...opts,
    });

  const events = createEventStream({
    baseUrl,
    EventSourceImpl,
    getLastSeq: () => lastSeq,
    setLastSeq: (seq) => {
      lastSeq = seq;
    },
  });

  return {
    version: Object.freeze({
      webVersion: WEB_VERSION,
      officialVersion: OFFICIAL_CLIENT_VERSION,
      sdkVersion: CLIENT_SDK_VERSION,
      protocolVersion: CLIENT_PROTOCOL_VERSION,
    }),
    approvalClient,
    request,
    makeClientMessageId,
    native: detectNativeBridge(),
    events,

    auth: {
      me: ({ refresh = false, signal } = {}) =>
        request(refresh ? "/app/api/me?refresh=1" : "/app/api/me", { signal, cache: "no-store" }),
      requestCode: (target) => post("/app/auth/request-code", { target }),
      requestAccess: (payload) => post("/app/auth/request-access", payload),
      loginCode: (code) => post("/app/login-code", { code }),
      loginInvite: (invite) => post("/app/login", { invite }),
      logout: () => post("/app/logout", {}),
    },

    nodes: {
      list: () => request("/app/api/nodes"),
      models: (nodeId) => request(`/app/api/models${qs({ nodeId })}`),
      limits: (nodeId) => request(`/app/api/limits${qs({ nodeId })}`),
    },

    sessions: {
      list: () => request("/app/api/sessions"),
      create: (payload) => post("/app/api/sessions", payload),
      history: (key, { limit = 600, ensure } = {}) =>
        request(`/app/api/sessions/history${qs({ key, limit, ensure })}`),
      send: (payload) =>
        post("/app/api/sessions/send", {
          clientMsgId: makeClientMessageId(),
          approvalClient,
          ...payload,
        }),
      abort: (sessionKey, runId) => post("/app/api/sessions/abort", { sessionKey, runId }),
      patch: (payload) => post("/app/api/sessions/patch", payload),
      delete: (sessionKey) => post("/app/api/sessions/delete", { sessionKey }),
      fork: (payload) => post("/app/api/sessions/fork", payload),
      rewind: (payload) => post("/app/api/sessions/rewind", payload),
      branch: (payload) => post("/app/api/sessions/branch", payload),
      move: (payload) => post("/app/api/sessions/move", payload),
      compact: (sessionKey) => post("/app/api/sessions/compact", { sessionKey }),
      context: (key, { verify = false } = {}) =>
        request(`/app/api/sessions/context${qs({ key, verify: verify ? 1 : undefined })}`),
      read: (sessionKey, entryId) => post("/app/api/sessions/read", { sessionKey, entryId }),
      answer: (payload) => post("/app/api/sessions/answer", payload),
      queued: (payload) => post("/app/api/sessions/queued", payload),
      subagents: (key) => request(`/app/api/sessions/subagents${qs({ key })}`),
      search: (q) => request(`/app/api/search/dialogs${qs({ q })}`),
      workspace: (payload) => post("/app/api/sessions/workspace", payload),
      mcps: (payload) => post("/app/api/sessions/mcps", payload),
      draft: (payload) => post("/app/api/sessions/draft", payload),
      telegramSync: (payload) => post("/app/api/sessions/telegram-sync", payload),
    },

    projects: {
      create: (payload) => post("/app/api/projects", payload),
      patch: (payload) => post("/app/api/projects/patch", payload),
      delete: (id) => post("/app/api/projects/delete", { id }),
      order: (order) => post("/app/api/projects/order", { order }),
      ungroupedDefaults: (payload) => post("/app/api/projects/ungrouped-defaults", payload),
    },

    devices: {
      pending: () => request("/app/api/devices/pending"),
      approve: (id) => post("/app/api/devices/approve", { id }),
      deny: (id) => post("/app/api/devices/deny", { id }),
      unpair: (id) => post("/app/api/devices/unpair", { id }),
      pcApproval: (action, body = {}, signal) =>
        post(`/app/api/pc-approvals/${action}`, { ...body, client: approvalClient }, { signal }),
      consoleDevices: () => request("/app/api/console/devices"),
    },

    storage: {
      list: (params) => request(`/app/api/storage/list${qs(params)}`),
      artifacts: () => request("/app/api/artifacts"),
      artifactText: (filePath, sessionKey) =>
        request(`/app/api/artifact-text${qs({ path: filePath, key: sessionKey })}`),
      deleteArtifact: (id) => post("/app/api/artifacts/delete", { id }),
      deleteFile: (payload) => post("/app/api/storage/delete", payload),
      uploadInit: (payload) => post("/app/api/storage/upload/init", payload),
      uploadFinish: (payload) => post("/app/api/storage/upload/finish", payload),
    },

    snapshots: {
      list: (sessionKey) => request(`/app/api/snapshots${qs({ sessionKey })}`),
      create: (payload) => post("/app/api/snapshots", payload),
      update: (id) => post("/app/api/snapshots/update", { id }),
      revoke: (id) => post("/app/api/snapshots/revoke", { id }),
    },

    clients: {
      list: () => request("/app/api/clients"),
      getBundle: (id, source = "catalog") => request(`/app/api/clients/bundle${qs({ id, source })}`),
      changelog: (since) => request(`/app/api/clients/changelog${qs({ since })}`),
      capabilities: () => request("/app/api/clients/capabilities"),
      publish: (payload) => post("/app/api/clients/publish", payload),
      unpublish: (payload) => post("/app/api/clients/unpublish", payload),
      deleteDraft: (payload) => post("/app/api/clients/draft/delete", payload),
    },
  };
}
