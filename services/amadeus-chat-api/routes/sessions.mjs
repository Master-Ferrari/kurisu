import path from "node:path";
import { isLegacySessionKey, LEGACY_CAPABILITIES } from "../legacy-reader.mjs";
import { isSelfChatKeyForOwner, selfChatKeyForOwner } from "../self-chat.mjs";
import { findOnlinePc } from "../pc-workspace-proxy.mjs";
import { createDialog, resolveDialogRoute, transferDialog, cancelTransferDialog, VALID_THINKING } from "../create-dialog.mjs";
import { filterAllowedWorkspace, normalizeSessionMcps, normalizeWorkspaceSpec, normalizeWsRelPath, resolveDefaultUserBase } from "../sandbox.mjs";
import { createDraftAttachmentHelper } from "../draft-attachments.mjs";
import { readJsonBody, sendJson } from "./helpers.mjs";

const SEND_IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
const SEND_IDEMPOTENCY_MAX = 500;
const CLIENT_MSG_ID_RE = /^[a-zA-Z0-9_-]{8,80}$/;
const sendIdempotencyByDb = new WeakMap();

function getSendIdempotencyCache(db) {
  let cache = sendIdempotencyByDb.get(db);
  if (!cache) {
    cache = new Map();
    sendIdempotencyByDb.set(db, cache);
  }
  return cache;
}

function readCachedSend(db, cacheKey) {
  const cache = getSendIdempotencyCache(db);
  const hit = cache.get(cacheKey);
  if (!hit) return null;
  if (Date.now() - hit.savedAt > SEND_IDEMPOTENCY_TTL_MS) {
    cache.delete(cacheKey);
    return null;
  }
  return hit.payload;
}

function writeCachedSend(db, cacheKey, payload) {
  const cache = getSendIdempotencyCache(db);
  cache.set(cacheKey, { savedAt: Date.now(), payload });
  if (cache.size > SEND_IDEMPOTENCY_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}



export async function handleSessionRoutes({
  req,
  res,
  pathname,
  urlObj,
  owner,
  db,
  legacyReader = null,
  chatOrchestrator,
  telegramBridge,
  nodes,
  workspaces = null,
  codexEngine,
  agyEngine,
  claudeEngine = null,
  adminService,
  userLimits = null,
  routing = null,
  nodeLimitHistory = null,
  selfChat,
  projectsStore,
  mediaStore,
  chatSnapshots = null,
  pilotCache,
  vmOpts,
  eventBus,
}) {
  const isAdmin = adminService.isAdmin(owner);
  const allowVm = Boolean(adminService?.getRights?.(owner)?.exec);
  const reqTz = String(req.headers["x-amadeus-timezone"] || "").trim();
  if (reqTz) chatOrchestrator.chatEvents?.rememberOwnerTimezone(owner, reqTz);

  const sanitizeWs = (ws) => filterAllowedWorkspace(ws, { isAdmin, allowVm });
  const sanitizeProject = (p) =>
    p && p.defaults ? { ...p, defaults: { ...p.defaults, workspace: sanitizeWs(p.defaults.workspace) } } : p;
  const sanitizeDefaults = (d) =>
    d && typeof d === "object" ? { ...d, workspace: sanitizeWs(d.workspace) } : d;
  const resolveFile = (absPath, opts) =>
    mediaStore.registerFile(owner, "main", absPath, opts);
  const draftAttachmentsHelper = createDraftAttachmentHelper({
    owner,
    userBase: vmOpts?.userBase,
    mediaStore,
    resolveFile,
  });

  async function resolveRequestedWorkspace(rawWs, { strictVm = false } = {}) {
    if (!rawWs || typeof rawWs !== "object") return { mode: "none" };
    if (rawWs.mode === "multi" && Array.isArray(rawWs.items)) {
      const resolvedItems = [];
      for (const item of rawWs.items) {
        if (!item || typeof item !== "object" || item.mode === "multi" || item.mode === "none") continue;
        const r = await resolveRequestedWorkspace(item, { strictVm });
        if (r && r.mode !== "none") resolvedItems.push(r);
      }
      return normalizeWorkspaceSpec({ mode: "multi", items: resolvedItems });
    }
    if (rawWs.mode === "host" || rawWs.mode === "vm") {
      return { mode: "none" };
    }
    if (rawWs.mode === "pc") {
      const snap = await pilotCache.get(owner, { force: strictVm });
      const onlineList = Array.isArray(snap.d?.devices) ? snap.d.devices : [];
      const pairedList = Array.isArray(snap.b?.bindings) ? snap.b.bindings : [];
      const targetBinding = String(rawWs.bindingId || "").trim();
      const targetDev = String(rawWs.deviceId || "").trim();
      const matchedOnline = findOnlinePc(onlineList, {
        bindingId: targetBinding, deviceId: targetDev, deviceLabel: rawWs.deviceLabel,
      });
      const matchedPaired = pairedList.find((x) => x.id === targetBinding);
      const shares = matchedOnline?.shares || [];
      const share = rawWs.shareId ? shares.find(s => s.id === rawWs.shareId)
        : rawWs.localPath ? shares.find(s => s.localPath === rawWs.localPath)
        : shares.length === 1 ? shares[0] : null;

      return {
        mode: "pc",
        name: String(
          share?.name || rawWs.name || matchedOnline?.shares?.[0]?.name || "project"
        ).slice(0, 120),
        bindingId: String(
          targetBinding || matchedOnline?.binding || matchedPaired?.id || ""
        ),
        deviceId: String(matchedOnline?.id || targetDev || ""),
        deviceLabel: String(
          matchedOnline?.label || matchedPaired?.label || rawWs.deviceLabel || "ПК"
        ),
        localPath: String(share?.localPath || rawWs.localPath || ""),
        ...(matchedOnline?.multiShare || rawWs.shareId ? { shareId: String(share?.id || rawWs.shareId || "") } : {}),
      };
    }
    if (rawWs.mode === "ws") {
      const wsId = String(rawWs.wsId || "").trim();
      if (!/^ws[1-9]\d{0,5}$/.test(wsId)) {
        if (strictVm) {
          throw Object.assign(new Error("некорректный идентификатор среды"), { status: 400 });
        }
        return { mode: "none" };
      }
      const relPath = normalizeWsRelPath(rawWs.relPath ?? ".");
      if (relPath === null) {
        if (strictVm) {
          throw Object.assign(new Error("некорректный путь папки в среде"), { status: 400 });
        }
        return { mode: "none" };
      }
      const wsInfo = workspaces?.inspect ? workspaces.inspect(owner, wsId) : { id: wsId, label: wsId };
      if (!wsInfo) {
        if (strictVm) {
          throw Object.assign(new Error(`нет доступа к среде ${wsId}`), { status: 403 });
        }
        return { mode: "none" };
      }
      const fallbackName = relPath === "." ? (rawWs.name || "projects") : relPath.split("/").pop();
      const label = String(wsInfo.name || rawWs.label || wsId).slice(0, 80);
      return {
        mode: "ws",
        wsId,
        relPath,
        name: String(rawWs.name || fallbackName).slice(0, 120),
        ...(label ? { label } : {}),
      };
    }
    return { mode: "none" };
  }

  function inspectSessionNode(rawNodeId) {
    const targetNodeId = String(rawNodeId || "nd1");
    if (!nodes?.inspect) {
      return {
        nodeId: targetNodeId,
        nodeInfo: null,
        isUpdating: false,
        nodeUnavailable: false,
        nodeMissing: false,
      };
    }
    const nodeInfo = nodes.inspect(owner, targetNodeId);
    const isUpdating =
      Boolean(nodes?.updates?.blocked?.(targetNodeId)) &&
      nodes?.updates?.status?.(targetNodeId)?.phase !== "offline";
    const nodeUnavailable = !nodeInfo || (!nodeInfo.online && !isUpdating);
    return {
      nodeId: targetNodeId,
      nodeInfo,
      isUpdating,
      nodeUnavailable,
      nodeMissing: !nodeInfo,
    };
  }

  async function enrichSessionWithModels(sess, subagentSummaries = null, snapshotCounts = null, waitCounts = null, branchesMap = null) {
    // Offline and revoked routes still have readable history.
    const nodeState = inspectSessionNode(sess.nodeId);
    const models = await nodes.models(sess).catch(() => []);
    const matched = models.find(
      (m) => m.id === sess.model || m.shortId === sess.model
    );
    const live = chatOrchestrator.getActiveRun(sess.key);
    const rawThinkingOptions = matched?.thinkingOptions || [
      "low",
      "medium",
      "high",
      "xhigh",
    ];
    const thinkingOptions = userLimits
      ? userLimits.filterThinkingOptions(owner, sess.engine, rawThinkingOptions)
      : rawThinkingOptions;
    const branch = branchesMap
      ? branchesMap.get(sess.key) || null
      : db.getSessionBranch(owner, sess.key);
    const parentKey = branch?.parentKey || "";
    const muted = Boolean(branch?.muted);
    const subagents = subagentSummaries
      ? subagentSummaries.get(sess.key) || { active: 0, total: 0 }
      : db.getSessionSubagentSummary(sess.key);
    const snapshotCount = snapshotCounts
      ? Number(snapshotCounts.get(sess.key) || 0)
      : chatSnapshots
        ? chatSnapshots.countForSession(owner, sess.key)
        : 0;
    return {
      ...sess,
      ...(nodeState.nodeUnavailable
        ? {
            nodeUnavailable: true,
            nodeMissing: nodeState.nodeMissing,
          }
        : {}),
      workspace: sanitizeWs(sess.workspace),
      parentKey,
      muted,
      ...(parentKey ? { pinned: false } : {}),
      thinkingOptions,
      subagents,
      snapshotCount,
      activeWaitsCount: waitCounts ? Number(waitCounts.get(sess.key) || 0) : chatOrchestrator.chatWaits.list(sess.key, owner).length,
      hasActiveRun: Boolean(live),
      activeRunId: live?.runId || null,
      activeRunStartedAt: live?.startedAt || 0,
      pendingQuestion: live?.pendingQuestion || null,
      pendingMcpRequest: live?.pendingMcpRequest || null,
    };
  }

  // GET /app/api/conversation?id=... (lookup owner's v3 session by key or engineThreadId)
  if (req.method === "GET" && pathname === "/app/api/conversation") {
    const cid = String(urlObj.searchParams.get("id") || "").trim();
    const match = db
      .listSessionsForOwner(owner)
      .find((s) => s.key === cid || (s.engineThreadId && s.engineThreadId === cid));
    if (!match) {
      sendJson(res, 404, { error: "Разговор не найден" });
      return true;
    }
    const msgs = db.listMessages(match.key, { limit: 300, resolveFile });
    sendJson(res, 200, {
      title: match.title,
      model: match.model,
      contextUsed: match.contextUsed,
      contextLimit: match.contextLimit,
      messages: msgs.map((m) => ({ role: m.role, text: m.text })),
    });
    return true;
  }

  function legacyBranchKeys(...keys) {
    if (!legacyReader || !keys.some(isLegacySessionKey)) return new Set();
    return new Set(legacyReader.listSessionsForOwner(owner, {
      overridesMap: db.getLegacyOverridesMap(owner),
    }).map(s => s.key));
  }

  if (req.method === "POST" && pathname === "/app/api/sessions/branch") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    if (typeof body.parentKey !== "string") {
      sendJson(res, 400, { error: "не указан родительский диалог" });
      return true;
    }
    const target = body.parentKey.trim();
    db.setSessionParent(owner, key, target, legacyBranchKeys(key, target));
    eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: key });
    sendJson(res, 200, { ok: true });
    return true;
  }

  // GET /app/api/sessions
  if (req.method === "GET" && pathname === "/app/api/sessions") {
    const rawSessions = db.listSessionsForOwner(owner);
    const subagentSummaries = db.getSubagentSummariesForOwner(owner);
    const snapshotCounts = chatSnapshots ? chatSnapshots.countBySessionForOwner(owner) : null;
    const waitCounts = chatOrchestrator.chatWaits.countBySessionForOwner(owner);
    const branches = db.sessionBranches(owner);
    const v3Sessions = await Promise.all(
      rawSessions.map((sess) => enrichSessionWithModels(sess, subagentSummaries, snapshotCounts, waitCounts, branches))
    );
    const legacySessions = legacyReader
      ? legacyReader.listSessionsForOwner(owner, {
          overridesMap: db.getLegacyOverridesMap(owner),
        })
      : [];

    const sessions = [...v3Sessions, ...legacySessions.map((s) => {
      const b = branches.get(s.key);
      const parentKey = b?.parentKey || "";
      return {
        ...s,
        parentKey,
        muted: Boolean(b?.muted),
        ...(parentKey ? { pinned: false } : {}),
      };
    })].sort(
      (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || Number(b.updatedAt || 0) - Number(a.updatedAt || 0)
    );
    sendJson(res, 200, {
      sessions,
      ...draftAttachmentsHelper.buildOwnerDraftMaps(db.getAllDraftStatesForOwner(owner)),
      projects: projectsStore.listForOwner(owner).map(sanitizeProject),
      ungroupedDefaults: sanitizeDefaults(projectsStore.getUngroupedDefaults(owner)),
      projectOrder: projectsStore.getProjectOrder(owner),
      collapsedProjects: projectsStore.getCollapsedProjects(owner),
      seq: eventBus.currentSeq(owner),
    });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/sessions/preview-route") {
    const body = await readJsonBody(req);
    const { nodeId, engine } = resolveDialogRoute({
      nodes, owner, body, projectsStore, adminService, routing, nodeLimitHistory,
    });
    sendJson(res, 200, { nodeId, engine });
    return true;
  }

  // POST /app/api/sessions (create a new dialog)
  if (req.method === "POST" && pathname === "/app/api/sessions") {
    const body = await readJsonBody(req);
    const created = await createDialog({
      nodes, owner, body, db, projectsStore, adminService, userLimits, agyEngine, codexEngine, claudeEngine,
      telegramBridge, eventBus, resolveRequestedWorkspace, legacyBranchKeys, routing, nodeLimitHistory,
    });
    sendJson(res, 200, { ok: true, ...created, session: await enrichSessionWithModels(created.session) });
    return true;
  }

  // POST /app/api/sessions/transfer (in-place route migration for v3 dialogs, or archive -> v3 conversion)
  if (req.method === "POST" && pathname === "/app/api/sessions/transfer") {
    const body = await readJsonBody(req);
    const sourceKey = String(body.sourceKey || body.sessionKey || "").trim();
    const transferred = await transferDialog({
      sourceKey,
      nodes,
      owner,
      body,
      db,
      legacyReader,
      chatOrchestrator,
      projectsStore,
      adminService,
      userLimits,
      agyEngine,
      codexEngine,
      claudeEngine,
      telegramBridge,
      eventBus,
      resolveRequestedWorkspace,
      legacyBranchKeys,
      routing,
      nodeLimitHistory,
    });

    const targetKey = transferred.session.key;
    const prevDraft = !transferred.isLegacySource
      ? db.getDraftState(owner, targetKey)
      : { text: "", attachments: [] };
    const hasOverrideText = body.draftText !== undefined;
    const hasOverrideAtts = body.draftAttachments !== undefined;
    const resolvedAtts = hasOverrideAtts
      ? draftAttachmentsHelper.resolveList(body.draftAttachments, {
          fallbackStored: prevDraft.attachments,
          allowAbsPath: false,
        })
      : {
          stored: prevDraft.attachments || [],
          client: draftAttachmentsHelper.hydrateList(prevDraft.attachments || []),
        };
    const nextDraftText = hasOverrideText ? String(body.draftText ?? "") : String(prevDraft.text || "");
    const clientId = typeof body.clientId === "string" ? body.clientId.trim().slice(0, 64) : "";

    if (hasOverrideText || hasOverrideAtts) {
      const savedDraft = db.setDraftState(owner, targetKey, {
        text: nextDraftText,
        attachments: resolvedAtts.stored,
      });
      eventBus.broadcast(owner, "draft", {
        sessionKey: targetKey,
        draftText: savedDraft.text,
        draftAttachments: resolvedAtts.client,
        clientId,
      });
    }

    sendJson(res, 200, {
      ok: true,
      inPlace: Boolean(transferred.inPlace),
      replaced: Boolean(transferred.replaced),
      cancelled: Boolean(transferred.cancelled),
      removedEntryId: transferred.removedEntryId || null,
      session: await enrichSessionWithModels(transferred.session),
      telegramCreated: Boolean(transferred.telegramCreated),
      draftText: nextDraftText,
      draftAttachments: resolvedAtts.client,
      transferMessage: transferred.transferMessage,
    });
    return true;
  }

  // POST /app/api/sessions/transfer/cancel (revert an uncommitted in-place transfer while its notice is still the last message)
  if (req.method === "POST" && pathname === "/app/api/sessions/transfer/cancel") {
    const body = await readJsonBody(req);
    const sessionKey = String(body.sessionKey || body.sourceKey || "").trim();
    const cancelled = await cancelTransferDialog({
      sessionKey,
      owner,
      db,
      chatOrchestrator,
      eventBus,
    });
    sendJson(res, 200, {
      ok: true,
      session: await enrichSessionWithModels(cancelled.session),
      removedEntryId: cancelled.removedEntryId,
    });
    return true;
  }

  if (req.method === "GET" && pathname === "/app/api/sessions/context") {
    const key = String(urlObj.searchParams.get("key") || "").trim();
    const usage = await chatOrchestrator.getContextUsage(key, owner, urlObj.searchParams.get("verify") === "1");
    sendJson(res, 200, usage);
    return true;
  }

  // GET /app/api/sessions/subagents?key=...
  if (req.method === "GET" && pathname === "/app/api/sessions/subagents") {
    const key = String(urlObj.searchParams.get("key") || "").trim();
    if (!key || isSelfChatKeyForOwner(key, owner) || isLegacySessionKey(key)) {
      sendJson(res, 200, { ok: true, sessionKey: key, active: 0, total: 0, items: [] });
      return true;
    }
    const sess = db.getSession(key, owner);
    if (!sess) {
      sendJson(res, 404, { error: "Диалог не найден" });
      return true;
    }
    const items = db.listSessionSubagents(sess.key);
    const active = items.filter((x) => x.status === "running").length;
    sendJson(res, 200, {
      ok: true,
      sessionKey: sess.key,
      active,
      total: items.length,
      items,
    });
    return true;
  }

  // GET /app/api/sessions/history?key=...&limit=600
  if (req.method === "GET" && pathname === "/app/api/sessions/history") {
    const key = String(urlObj.searchParams.get("key") || "").trim();
    const limit = Number(urlObj.searchParams.get("limit") || 600);
    const ensureNum = Math.max(0, Math.floor(Number(urlObj.searchParams.get("ensureNum") || 0)));

    if (isSelfChatKeyForOwner(key, owner)) {
      const messages = selfChat.getHistory(owner, { resolveFile });
      sendJson(res, 200, {
        messages,
        ...(() => {
          const d = db.getDraftState(owner, key);
          return { draftText: d.text, draftAttachments: draftAttachmentsHelper.hydrateList(d.attachments) };
        })(),
        pendingQuestion: null,
        workspace: { mode: "none" },
        hasActiveRun: false,
        activeRunId: null,
        activeRunStartedAt: 0,
        activeRunStatus: "",
        activeRunText: "",
        activeRunTools: [],
        steps: [],
        seq: eventBus.currentSeq(owner),
      });
      return true;
    }

    if (isLegacySessionKey(key)) {
      if (!legacyReader) {
        sendJson(res, 404, { error: "Архив недоступен" });
        return true;
      }
      const legData = legacyReader.getSessionAndMessages(owner, key, {
        limit,
        ensureNum,
        resolveFile,
        overridesMap: db.getLegacyOverridesMap(owner),
      });
      if (!legData) {
        sendJson(res, 404, { error: "Архивный диалог не найден" });
        return true;
      }
      sendJson(res, 200, {
        messages: legData.messages,
        legacy: true,
        legacyRef: legData.session.legacyRef,
        legacySnippet: legData.session.legacySnippet,
        capabilities: LEGACY_CAPABILITIES,
        draftText: "",
        draftAttachments: [],
        pendingQuestion: null,
        workspace: legData.session.workspace,
        hasActiveRun: false,
        activeRunId: null,
        activeRunStartedAt: 0,
        activeRunStatus: "",
        activeRunText: "",
        activeRunTools: [],
        steps: [],
        seq: eventBus.currentSeq(owner),
      });
      return true;
    }

    const sess = db.getSession(key, owner);
    if (!sess) {
      sendJson(res, 404, { error: "Диалог не найден" });
      return true;
    }

    const messages = db.listMessages(sess.key, {
      limit,
      ensureNum,
      includeStreaming: false,
      resolveFile,
    });
    const live = chatOrchestrator.getActiveRun(sess.key);
    const subagentItems = db.listSessionSubagents(sess.key);
    const subagents = {
      active: subagentItems.filter((x) => x.status === "running").length,
      total: subagentItems.length,
      items: subagentItems,
    };
    const histNodeState = inspectSessionNode(sess.nodeId);

    sendJson(res, 200, {
      messages,
      ...(histNodeState.nodeUnavailable
        ? {
            nodeUnavailable: true,
            nodeMissing: histNodeState.nodeMissing,
          }
        : {}),
      queued: chatOrchestrator.queuedTurns.list(sess.key, owner).filter((q) => !q.isWaitWakeup),
      waits: chatOrchestrator.chatWaits.list(sess.key, owner),
      events: chatOrchestrator.chatEvents.list(sess.key, owner),
      defaultTimezone: chatOrchestrator.chatEvents.getOwnerTimezone(owner),
      ...(() => {
        const d = db.getDraftState(owner, sess.key);
        return { draftText: d.text, draftAttachments: draftAttachmentsHelper.hydrateList(d.attachments) };
      })(),
      capabilities: sess.capabilities,
      pendingQuestion: live?.pendingQuestion || null,
      pendingMcpRequest: live?.pendingMcpRequest || null,
      workspace: sanitizeWs(sess.workspace),
      mcps: sess.mcps || [],
      hasActiveRun: Boolean(live),
      activeRunId: live?.runId || null,
      activeRunStartedAt: live?.startedAt || 0,
      activeRunStatus: live?.status || "",
      activeRunText: live?.text || "",
      activeRunTools: live?.tools || [],
      steps: live?.steps || [],
      subagents,
      seq: eventBus.currentSeq(owner),
    });
    return true;
  }

  // POST /app/api/sessions/draft (save per-chat composer draft on server)
  if (req.method === "POST" && pathname === "/app/api/sessions/draft") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    if (!key || isLegacySessionKey(key)) {
      sendJson(res, 200, { ok: true, draftText: "", draftAttachments: [] });
      return true;
    }
    if (!isSelfChatKeyForOwner(key, owner) && !db.getSession(key, owner)) {
      sendJson(res, 404, { error: "Диалог не найден" });
      return true;
    }
    const prevDraft = db.getDraftState(owner, key);
    const hasText = body.draftText !== undefined;
    const hasAtts = body.draftAttachments !== undefined;
    const resolvedAtts = hasAtts
      ? draftAttachmentsHelper.resolveList(body.draftAttachments, {
          fallbackStored: prevDraft.attachments,
          allowAbsPath: false,
        })
      : null;
    const savedState = db.setDraftState(owner, key, {
      ...(hasText ? { text: body.draftText ?? "" } : {}),
      ...(resolvedAtts ? { attachments: resolvedAtts.stored } : {}),
    });
    const saved = savedState.text;
    const savedAttachments = resolvedAtts
      ? resolvedAtts.client
      : draftAttachmentsHelper.hydrateList(savedState.attachments);
    eventBus.broadcast(owner, "draft", {
      sessionKey: key,
      draftText: saved,
      draftAttachments: savedAttachments,
      clientId: String(body.clientId || ""),
    });
    sendJson(res, 200, { ok: true, draftText: saved, draftAttachments: savedAttachments });
    return true;
  }

  // POST /app/api/sessions/send
  if (req.method === "POST" && pathname === "/app/api/sessions/send") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const rawClientMsgId = String(body.clientMessageId || "").trim();
    const clientMessageId = CLIENT_MSG_ID_RE.test(rawClientMsgId) ? rawClientMsgId : "";
    const idempotencyKey = clientMessageId ? `${owner}:${key}:${clientMessageId}` : "";

    if (idempotencyKey) {
      const cached = readCachedSend(db, idempotencyKey);
      if (cached) {
        sendJson(res, 200, { ...cached, deduped: true });
        return true;
      }
    }

    if (isLegacySessionKey(key)) {
      sendJson(res, 400, { error: "Это архивный диалог из старой версии Amadeus (только чтение)" });
      return true;
    }

    if (!isSelfChatKeyForOwner(key, owner)) {
      const targetSess = db.getSession(key, owner);
      if (!targetSess) {
        sendJson(res, 404, { error: "Сессия не найдена" });
        return true;
      }
      const nodeState = inspectSessionNode(targetSess.nodeId);
      if (nodeState.nodeUnavailable) {
        sendJson(res, 503, { error: "нода диалога недоступна (доступен только просмотр)" });
        return true;
      }
    }

    const attachments = (Array.isArray(body.attachments) ? body.attachments : []).map(a => {
      if (typeof a?.relPath === "string" && a.relPath) return { relPath: a.relPath, name: a.name, mime: a.mime };
      if (a?.absPath && !isSelfChatKeyForOwner(key, owner)) return { absPath: a.absPath, name: a.name, mime: a.mime };
      const file =
        mediaStore.getForOwner(a?.token, owner) ||
        draftAttachmentsHelper.resolveFallbackToken(a?.token, db.getDraftState(owner, key).attachments);
      if (!file) throw Object.assign(new Error("вложение недоступно"), { status: 400 });
      return { absPath: file.realPath, name: file.name, mime: file.mime };
    });
    if (isSelfChatKeyForOwner(key, owner)) {
      const ownerRoot = path.join(vmOpts?.userBase || resolveDefaultUserBase(), String(owner));
      const filePaths = attachments.map(a => ({
        absPath: a.absPath || `${ownerRoot}/${a.relPath.replace(/^\/+/, "")}`,
        name: a.name || a.relPath.split("/").pop(),
        mime: a.mime || "",
      }));
      const saved = selfChat.appendMessage(owner, {
        text: body.message || "",
        filePaths,
        resolveFile,
      });
      if (body.clearDraft !== false) {
        db.clearDraft(owner, key);
      eventBus.broadcast(owner, "draft", {
        sessionKey: key,
        draftText: "",
        draftAttachments: [],
        clientId: typeof body.clientId === "string" ? body.clientId.trim().slice(0, 64) : "",
      });
      }
      eventBus.broadcast(owner, "selfchat", {
        sessionKey: selfChatKeyForOwner(owner),
        action: "append",
        message: saved,
      });
      const payload = { ok: true, message: saved };
      if (idempotencyKey) writeCachedSend(db, idempotencyKey, payload);
      sendJson(res, 200, payload);
      return true;
    }

    const rawClientDev = String(req.headers["x-amadeus-client-device"] || body.clientDeviceId || "").trim().toLowerCase();
    const clientDeviceId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(rawClientDev)
      ? rawClientDev
      : "";

    const clientId = typeof body.clientId === "string" ? body.clientId.trim().slice(0, 64) : "";

    const started = chatOrchestrator.startTurn({
      sessionKey: key,
      owner,
      text: body.message || "",
      attachments,
      thinkingOverride: VALID_THINKING.has(String(body.thinking || "")) ? String(body.thinking) : "",
      approvalClient: /^[a-f0-9]{32}$/.test(body.approvalClient || "") ? body.approvalClient : "",
      clientId,
      clientDeviceId,
      ...(clientMessageId ? { clientMessageId } : {}),
      origin: { source: "web" },
    });
    if (body.clearDraft !== false) {
      db.clearDraft(owner, key);
      eventBus.broadcast(owner, "draft", {
        sessionKey: key,
        draftText: "",
        draftAttachments: [],
        clientId: typeof body.clientId === "string" ? body.clientId.trim().slice(0, 64) : "",
      });
    }

    if (started.queued && body.interruptRunId && !chatOrchestrator.isDraining?.()) {
      chatOrchestrator.queuedTurns.change(key, owner, started.runId, "send");
      if (chatOrchestrator.getActiveRun(key)?.runId === body.interruptRunId) {
        await chatOrchestrator.abortTurn(key, owner);
      }
    }
    const userEntryId = started.userMessage?.entryId || null;
    const payload = {
      ok: true,
      runId: started.runId,
      queued: Boolean(started.queued),
      ...(started.deduped ? { deduped: true } : {}),
      entryId: userEntryId,
      ...(userEntryId ? { num: db.getMessageNum(key, userEntryId) } : {}),
      seq: eventBus.currentSeq(owner),
    };
    if (idempotencyKey) writeCachedSend(db, idempotencyKey, payload);
    sendJson(res, 200, payload);
    return true;
  }

  // Change a waiting item by its exact id. Admission and cancellation cannot both win.
  if (req.method === "POST" && pathname === "/app/api/sessions/queued") {
    const { sessionKey, id, action, interruptRunId } = await readJsonBody(req);
    if (!["cancel", "send"].includes(action)) {
      sendJson(res, 400, { error: "неизвестное действие" });
      return true;
    }
    const changed = chatOrchestrator.queuedTurns.change(sessionKey, owner, id, action);
    if (changed && action === "send" && interruptRunId && chatOrchestrator.getActiveRun(sessionKey)?.runId === interruptRunId) {
      await chatOrchestrator.abortTurn(sessionKey, owner);
    }
    sendJson(res, changed ? 200 : 409, changed ? { ok: true } : { error: "сообщения уже нет в очереди" });
    return true;
  }

  // POST /app/api/sessions/waits/cancel
  if (req.method === "POST" && pathname === "/app/api/sessions/waits/cancel") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    if (!key) {
      sendJson(res, 400, { error: "не указан диалог" });
      return true;
    }
    const result = chatOrchestrator.chatWaits.cancel(key, owner, {
      waitId: body.waitId,
      all: Boolean(body.all),
    });
    sendJson(res, result.ok ? 200 : 404, {
      ...result,
      waits: chatOrchestrator.chatWaits.list(key, owner),
    });
    return true;
  }

  // POST /app/api/sessions/events/update
  if (req.method === "POST" && pathname === "/app/api/sessions/events/update") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const eventId = String(body.eventId || "").trim();
    if (!key || !eventId) {
      sendJson(res, 400, { error: "не указан диалог или событие" });
      return true;
    }
    const result = chatOrchestrator.chatEvents.updateEvent(key, owner, eventId, {
      schedule: body.schedule,
      at: body.at,
      timezone: body.timezone,
      recurring: body.recurring,
      prompt: body.prompt,
      label: body.label,
      enabled: body.enabled,
    });
    const status = result.ok ? 200 : result.error === "Событие не найдено." ? 404 : 400;
    sendJson(res, status, {
      ...result,
      events: chatOrchestrator.chatEvents.list(key, owner),
    });
    return true;
  }

  // POST /app/api/sessions/events/delete
  if (req.method === "POST" && pathname === "/app/api/sessions/events/delete") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    if (!key) {
      sendJson(res, 400, { error: "не указан диалог" });
      return true;
    }
    const result = chatOrchestrator.chatEvents.deleteEvent(key, owner, {
      eventId: body.eventId,
      all: Boolean(body.all),
    });
    sendJson(res, result.ok ? 200 : 404, {
      ...result,
      events: chatOrchestrator.chatEvents.list(key, owner),
    });
    return true;
  }

  // POST /app/api/sessions/abort
  if (req.method === "POST" && pathname === "/app/api/sessions/abort") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const aborted = await chatOrchestrator.abortTurn(key, owner, body.runId);
    sendJson(res, 200, { ok: true, aborted });
    return true;
  }

  // POST /app/api/sessions/read
  if (req.method === "POST" && pathname === "/app/api/sessions/read") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const cleared = !isSelfChatKeyForOwner(key, owner) && db.markSessionRead(key, owner, body.entryId ?? null);
    if (cleared) eventBus.broadcast(owner, "sessions", { action: "read", sessionKey: key });
    sendJson(res, 200, { ok: true, cleared });
    return true;
  }

  // POST /app/api/sessions/patch
  if (req.method === "POST" && pathname === "/app/api/sessions/patch") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();

    if (isLegacySessionKey(key)) {
    const branch = db.getSessionBranch(owner, key);
    if (typeof body.muted === "boolean" && !branch) {
      sendJson(res, 409, { error: "мьют доступен только для подчатов" });
      return true;
    }
    if (body.pinned === true && branch) {
      sendJson(res, 409, { error: "закреп недоступен для подчатов" });
      return true;
    }
    const legPatch = {};
      if (typeof body.title === "string" && body.title.trim()) {
        legPatch.title = body.title.trim().slice(0, 120);
      }
      if (typeof body.pinned === "boolean" && !branch) legPatch.pinned = body.pinned;
      if (typeof body.muted === "boolean") db.setSessionMuted(owner, key, body.muted);
      db.upsertLegacyOverride(owner, key, legPatch);
      eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: key });
      const legData = legacyReader?.getSessionAndMessages(owner, key, {
        limit: 1,
        overridesMap: db.getLegacyOverridesMap(owner),
      });
      const updatedBranch = db.getSessionBranch(owner, key);
      const legSession = legData?.session || { key };
      sendJson(res, 200, {
        ok: true,
        session: {
          ...legSession,
          parentKey: updatedBranch?.parentKey || "",
          muted: Boolean(updatedBranch?.muted),
          ...(updatedBranch ? { pinned: false } : {}),
        },
      });
      return true;
    }

    const prev = db.getSession(key, owner);
    if (!prev) {
      sendJson(res, 404, { error: "Диалог не найден" });
      return true;
    }

    if ("nodeId" in body || "engine" in body) {
      sendJson(res, 409, { error: "нода и движок закреплены за диалогом" });
      return true;
    }
    const branch = db.getSessionBranch(owner, key);
    if (typeof body.muted === "boolean" && !branch) {
      sendJson(res, 409, { error: "мьют доступен только для подчатов" });
      return true;
    }
    if (body.pinned === true && branch) {
      sendJson(res, 409, { error: "закреп недоступен для подчатов" });
      return true;
    }
    const patch = { touchUpdatedAt: false };
    if (typeof body.title === "string" && body.title.trim()) {
      patch.title = body.title.trim().slice(0, 120);
    }
    if (typeof body.pinned === "boolean" && !branch) patch.pinned = body.pinned;
    if (typeof body.muted === "boolean") db.setSessionMuted(owner, key, body.muted);
    if (typeof body.unread === "boolean") patch.unread = body.unread;
    if (typeof body.autoApprove === "boolean") patch.autoApprove = body.autoApprove;
    if (typeof body.readOnly === "boolean") patch.readOnly = body.readOnly;
    if (typeof body.model === "string" && body.model.trim()) {
      const nextModel = body.model.trim();
      if (userLimits) {
        const engModels = await nodes.models(prev).catch(() => []);
        const meta = engModels.find((m) => m.id === nextModel || m.shortId === nextModel) || null;
        userLimits.assertModelAndThinking(owner, { engine: prev.engine, model: nextModel, modelMeta: meta });
      }
      patch.model = nextModel;
    }
    if (typeof body.thinkingLevel === "string" && VALID_THINKING.has(body.thinkingLevel.trim())) {
      const nextThink = body.thinkingLevel.trim();
      if (userLimits) {
        userLimits.assertModelAndThinking(owner, { engine: prev.engine, thinkingLevel: nextThink });
      }
      patch.thinkingLevel = nextThink;
    }
    if (typeof body.telegramMirrorEnabled === "boolean") {
      patch.telegramMirrorEnabled = body.telegramMirrorEnabled;
    }
    if (Array.isArray(body.mcps)) {
      patch.mcps = normalizeSessionMcps(body.mcps);
    }

    let updated = db.patchSession(key, owner, patch);

    if (patch.title && patch.title !== prev.title && updated.tgThreadId) {
      telegramBridge.renameTopicIfLinked(updated, patch.title).catch(() => {});
    }

    if (body.telegramMirrorEnabled === true && !updated.tgThreadId) {
      const linked = await telegramBridge.ensureTopicForSession(key, owner).catch(() => null);
      if (linked) updated = linked;
    }

    eventBus.broadcast(owner, "sessions", {
      action: "patched",
      sessionKey: key,
    });
    sendJson(res, 200, { ok: true, session: await enrichSessionWithModels(updated) });
    return true;
  }

  // POST /app/api/sessions/delete
  if (req.method === "POST" && pathname === "/app/api/sessions/delete") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    if (isLegacySessionKey(key)) {
      db.upsertLegacyOverride(owner, key, { hidden: true });
      eventBus.broadcast(owner, "sessions", { action: "deleted", sessionKey: key });
      sendJson(res, 200, { ok: true });
      return true;
    }
    chatOrchestrator.queuedTurns.discard(key, owner);
    chatOrchestrator.chatWaits.onSessionDeleted(key, owner);
    chatOrchestrator.chatEvents.onSessionDeleted(key, owner);
    await chatOrchestrator.abortTurn(key, owner).catch(() => {});
    const deleted = db.deleteSession(key, owner);
    if (!deleted) {
      sendJson(res, 404, { error: "Диалог не найден" });
      return true;
    }
    eventBus.broadcast(owner, "sessions", { action: "deleted", sessionKey: key });
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /app/api/sessions/compact
  if (req.method === "POST" && pathname === "/app/api/sessions/compact") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const resCompact = await chatOrchestrator.compactSession(key, owner);
    sendJson(res, 200, { ok: true, ...resCompact });
    return true;
  }

  // POST /app/api/sessions/fork
  if (req.method === "POST" && pathname === "/app/api/sessions/fork") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const forked = await chatOrchestrator.forkSession(key, owner, {
      entryId: String(body.entryId || ""),
      title: body.title || "",
    });
    const forkAtts = draftAttachmentsHelper.resolveList(forked.editorFiles || [], { allowAbsPath: true });
    if (forked.editorText || forkAtts.stored.length) {
      db.setDraftState(owner, forked.session.key, {
        text: forked.editorText || "",
        attachments: forkAtts.stored,
      });
    }
    sendJson(res, 200, {
      ok: true,
      session: await enrichSessionWithModels(forked.session),
      editorText: forked.editorText,
      editorAttachments: forkAtts.client,
    });
    return true;
  }

  // POST /app/api/sessions/rewind
  if (req.method === "POST" && pathname === "/app/api/sessions/rewind") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const rewound = await chatOrchestrator.rewindSession(key, owner, {
      entryId: String(body.entryId || ""),
    });
    let rewoundAttachments = [];
    if (rewound.editorText !== undefined) {
      const existingDraft = db.getDraftState(owner, key);
      const mergedAtts = draftAttachmentsHelper.mergeLists(
        rewound.editorFiles || [],
        existingDraft.attachments || [],
        { allowAbsPath: true }
      );
      rewoundAttachments = mergedAtts.client;
      const savedRewindDraft = db.setDraftState(owner, key, {
        text: rewound.editorText || "",
        attachments: mergedAtts.stored,
      });
      eventBus.broadcast(owner, "draft", {
        sessionKey: key,
        draftText: savedRewindDraft.text,
        draftAttachments: rewoundAttachments,
        clientId: typeof body.clientId === "string" ? body.clientId.trim().slice(0, 64) : "",
      });
    }
    sendJson(res, 200, { ok: true, editorText: rewound.editorText, editorAttachments: rewoundAttachments });
    return true;
  }

  // POST /app/api/sessions/telegram-sync
  if (req.method === "POST" && pathname === "/app/api/sessions/telegram-sync") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const syncRes = await telegramBridge.syncSessionToTelegram(key, owner);
    eventBus.broadcast(owner, "sessions", {
      action: "patched",
      sessionKey: key,
    });
    sendJson(res, 200, { ok: true, ...syncRes });
    return true;
  }

  // POST /app/api/sessions/workspace
  if (req.method === "POST" && pathname === "/app/api/sessions/workspace") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const sess = db.getSession(key, owner);
    if (!sess) {
      sendJson(res, 404, { error: "Диалог не найден" });
      return true;
    }

    const workspace = await resolveRequestedWorkspace(body, { strictVm: true });
    nodes.checkWorkspace(sess.nodeId, workspace);

    const updated = db.patchSession(key, owner, {
      workspace,
      touchUpdatedAt: false,
    });
    eventBus.broadcast(owner, "sessions", {
      action: "workspace",
      sessionKey: key,
      workspace: updated.workspace,
    });
    sendJson(res, 200, { ok: true, workspace: updated.workspace });
    return true;
  }

  // POST /app/api/sessions/mcps
  if (req.method === "POST" && pathname === "/app/api/sessions/mcps") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const sess = db.getSession(key, owner);
    if (!sess) {
      sendJson(res, 404, { error: "Диалог не найден" });
      return true;
    }

    const disabledBuiltins = new Set(db.getDisabledBuiltinMcps?.(owner) || []);
    const mcps = normalizeSessionMcps(body.mcps).filter(
      (m) => !(m.builtin || m.bindingId === "amadeus") || !disabledBuiltins.has(m.name)
    );
    const updated = db.patchSession(key, owner, {
      mcps,
      touchUpdatedAt: false,
    });
    eventBus.broadcast(owner, "sessions", {
      action: "mcps",
      sessionKey: key,
      mcps: updated.mcps,
    });
    sendJson(res, 200, { ok: true, mcps: updated.mcps });
    return true;
  }

  // POST /app/api/sessions/answer
  if (req.method === "POST" && pathname === "/app/api/sessions/answer") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const ansRes = await chatOrchestrator.answerQuestion(key, owner, {
      questionId: body.questionId,
      answers: Array.isArray(body.answers) ? body.answers : [],
      action: body.action || "accept",
    });
    sendJson(res, 200, ansRes);
    return true;
  }

  // Self-chat routes
  if (req.method === "POST" && pathname === "/app/api/selfchat/edit") {
    const body = await readJsonBody(req);
    const updated = selfChat.editMessage(owner, body.entryId, body.text, {
      resolveFile,
    });
    if (!updated) {
      sendJson(res, 404, { error: "Заметка не найдена" });
      return true;
    }
    eventBus.broadcast(owner, "selfchat", {
      sessionKey: selfChatKeyForOwner(owner),
      action: "edit",
      message: updated,
    });
    sendJson(res, 200, { ok: true, message: updated });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/selfchat/forward") {
    const body = await readJsonBody(req);
    const filePaths = [];
    if (Array.isArray(body.mediaTokens)) {
      for (const tok of body.mediaTokens) {
        const entry = mediaStore.getForOwner(String(tok || ""), owner);
        if (entry?.realPath) {
          filePaths.push({
            absPath: entry.realPath,
            name: entry.name,
            mime: entry.mime,
          });
        }
      }
    }
    const saved = selfChat.appendMessage(owner, {
      text: body.text || "",
      filePaths,
      origin: body.origin || null,
      resolveFile,
    });
    eventBus.broadcast(owner, "selfchat", {
      sessionKey: selfChatKeyForOwner(owner),
      action: "append",
      message: saved,
    });
    sendJson(res, 200, { ok: true, message: saved });
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/selfchat/delete") {
    const body = await readJsonBody(req);
    const entryId = String(body.entryId || "");
    const ok = selfChat.deleteMessage(owner, entryId);
    if (!ok) {
      sendJson(res, 404, { error: "Заметка не найдена" });
      return true;
    }
    eventBus.broadcast(owner, "selfchat", {
      sessionKey: selfChatKeyForOwner(owner),
      action: "delete",
      entryId,
    });
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}
