import { readAgyBrainTranscript } from "../subagents.mjs";
import { isSessionOwnedBy, resolveAgentForOwner } from "../user-scope.mjs";
import { readJsonBody, sendJson } from "./helpers.mjs";

export async function handleInternalSubagentRoutes({
  req,
  res,
  pathname,
  authenticateInternalKeyOnly,
  openclawConfig,
  stateStore,
  subagentManager,
  resolveOwnerForEventKey,
}) {
  // POST /internal/subagents/delegate (called by OpenClaw amadeus_subagent tool -> cross-engine AGY/OpenClaw!)
  if (req.method === "POST" && pathname === "/internal/subagents/delegate") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const parentSessionKey = String(body.parentSessionKey || "").trim();
    const owner = resolveOwnerForEventKey(parentSessionKey);
    if (!owner) {
      sendJson(res, 403, { ok: false, error: "Could not resolve owner for parentSessionKey" });
      return true;
    }
    const agentId = resolveAgentForOwner(owner, openclawConfig);
    const result = await subagentManager.delegateAndWait({
      owner,
      agentId,
      parentSessionKey,
      engine: body.engine || "agy",
      preset: body.preset || "researcher",
      role: body.role || "",
      mode: body.mode || "",
      model: body.model || "",
      thinkingLevel: body.thinkingLevel || "",
      prompt: body.prompt || "",
      wait: body.wait !== false,
      timeoutMs: Number(body.timeoutMs || 180_000),
    });
    sendJson(res, 200, { ok: true, subagent: result });
    return true;
  }

  // POST /internal/subagents/status (poll/list subagents for a parent session from OpenClaw tool)
  if (req.method === "POST" && pathname === "/internal/subagents/status") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const parentSessionKey = String(body.parentSessionKey || "").trim();
    const owner = resolveOwnerForEventKey(parentSessionKey);
    if (!owner) {
      sendJson(res, 403, { ok: false, error: "Could not resolve owner for parentSessionKey" });
      return true;
    }
    if (body.id) {
      const rec = subagentManager.getForOwner(body.id, owner);
      if (!rec) {
        sendJson(res, 404, { ok: false, error: "Subagent not found" });
        return true;
      }
      sendJson(res, 200, { ok: true, subagent: rec });
      return true;
    }
    const data = subagentManager.listForOwner(owner, { parentSessionKey });
    sendJson(res, 200, { ok: true, ...data });
    return true;
  }

  return false;
}

export async function handleSubagentRoutes({
  req,
  res,
  pathname,
  urlObj,
  owner,
  agentId,
  stateStore,
  adminService,
  agyBackend,
  subagentManager,
  agyBrainDir,
}) {
  // GET /app/api/conversation?id=<uuid-or-subagent-id> (for [label](conversation://...) links)
  if (req.method === "GET" && pathname === "/app/api/conversation") {
    const id = String(urlObj.searchParams.get("id") || "").trim();
    if (!id) {
      sendJson(res, 400, { error: "id is required" });
      return true;
    }
    const directSub = subagentManager.getForOwner(id, owner) || subagentManager.findByConversationIdForOwner(id, owner);
    if (directSub) {
      const data = await subagentManager.getHistory({ id: directSub.id, owner, agentId });
      sendJson(res, 200, {
        ok: true,
        id,
        title: data.subagent?.role || "субагент",
        model: data.subagent?.model || "",
        contextUsed: Number(data.subagent?.contextUsed || 0),
        contextLimit: Number(data.subagent?.contextLimit || 0),
        subagent: data.subagent,
        messages: data.messages || [],
      });
      return true;
    }
    // Check if id matches an owned AGY session conversationId
    if (agyBackend) {
      for (const s of agyBackend.listSessionsForOwner(owner, stateStore)) {
        if (s.conversationId && s.conversationId.toLowerCase() === id.toLowerCase()) {
          const msgs = agyBackend.getHistory(s.key);
          const brain = readAgyBrainTranscript(id, agyBrainDir ? { brainDir: agyBrainDir } : {});
          sendJson(res, 200, {
            ok: true,
            id,
            sessionKey: s.key,
            title: s.title || brain?.title || "разговор",
            model: s.model || brain?.model || "",
            contextUsed: Number(brain?.contextUsed || 0),
            contextLimit: Number(brain?.contextLimit || 0),
            messages: msgs.length ? msgs : brain?.messages || [],
          });
          return true;
        }
      }
    }
    // Fallback: AGY brain subagent transcript (only for AGY-enabled users, strictly validated UUID)
    if (!adminService?.hasAgyAccess?.(owner)) {
      sendJson(res, 403, { error: "Нет доступа к этому разговору" });
      return true;
    }
    const brain = readAgyBrainTranscript(id, agyBrainDir ? { brainDir: agyBrainDir } : {});
    if (!brain) {
      sendJson(res, 404, { error: "Разговор не найден" });
      return true;
    }
    sendJson(res, 200, { ok: true, ...brain });
    return true;
  }
  // GET /app/api/subagents?parentKey=...
  if (req.method === "GET" && pathname === "/app/api/subagents") {
    const parentKey = String(urlObj.searchParams.get("parentKey") || "").trim();
    if (parentKey && !isSessionOwnedBy(parentKey, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    const data = subagentManager.listForOwner(owner, { parentSessionKey: parentKey });
    sendJson(res, 200, data);
    return true;
  }

  // POST /app/api/subagents/spawn
  if (req.method === "POST" && pathname === "/app/api/subagents/spawn") {
    const body = await readJsonBody(req);
    const parentSessionKey = String(body.parentSessionKey || "").trim();
    if (!parentSessionKey || !isSessionOwnedBy(parentSessionKey, owner, stateStore)) {
      sendJson(res, 403, { error: "Parent session does not belong to this user" });
      return true;
    }
    const subagent = await subagentManager.spawn({
      owner,
      agentId,
      parentSessionKey,
      engine: body.engine || "",
      preset: body.preset || "researcher",
      role: body.role || "",
      mode: body.mode || "",
      model: body.model || "",
      thinkingLevel: body.thinkingLevel || "",
      prompt: body.prompt || "",
    });
    sendJson(res, 200, { ok: true, subagent });
    return true;
  }

  // GET /app/api/subagents/history?id=...
  if (req.method === "GET" && pathname === "/app/api/subagents/history") {
    const id = String(urlObj.searchParams.get("id") || "").trim();
    if (!id) {
      sendJson(res, 400, { error: "id is required" });
      return true;
    }
    const data = await subagentManager.getHistory({ id, owner, agentId });
    sendJson(res, 200, data);
    return true;
  }

  // POST /app/api/subagents/send
  if (req.method === "POST" && pathname === "/app/api/subagents/send") {
    const body = await readJsonBody(req);
    const subagent = await subagentManager.sendFollowUp({
      id: body.id,
      owner,
      agentId,
      text: body.text || "",
    });
    sendJson(res, 200, { ok: true, subagent });
    return true;
  }

  // POST /app/api/subagents/abort
  if (req.method === "POST" && pathname === "/app/api/subagents/abort") {
    const body = await readJsonBody(req);
    const subagent = await subagentManager.abort({ id: body.id, owner });
    sendJson(res, 200, { ok: true, subagent });
    return true;
  }

  // POST /app/api/subagents/delete
  if (req.method === "POST" && pathname === "/app/api/subagents/delete") {
    const body = await readJsonBody(req);
    const deleted = await subagentManager.remove({ id: body.id, owner });
    sendJson(res, 200, { ok: true, deleted });
    return true;
  }

  return false;
}
