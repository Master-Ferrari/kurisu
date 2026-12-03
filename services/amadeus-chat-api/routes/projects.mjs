import { isAgySessionKey } from "../agy-backend.mjs";
import { isSessionOwnedBy } from "../user-scope.mjs";
import { resolveVmPath } from "../vm-browser.mjs";
import { readJsonBody, sendJson } from "./helpers.mjs";

export async function handleProjectRoutes({
  req,
  res,
  pathname,
  urlObj,
  owner,
  gateway,
  stateStore,
  agyBackend,
  projectsStore,
  dialogSearch,
  vmOpts,
  activeRuns,
  broadcastToOwner,
}) {
  // GET /app/api/search/dialogs?q=... (global owner-scoped search across dialog titles & contents)
  if (req.method === "GET" && pathname === "/app/api/search/dialogs") {
    const q = String(urlObj?.searchParams?.get("q") || "").trim();
    if (!q) {
      sendJson(res, 200, { ok: true, query: "", titleMatches: [], contentMatches: [] });
      return true;
    }
    const raw = await dialogSearch.search({
      owner,
      scope: "all",
      query: q,
      includeCurrent: true,
      includeSelfChat: true,
      limit: 25,
      maxPerDialog: 3,
    });
    const results = Array.isArray(raw?.results) ? raw.results : [];
    const titleMatches = results
      .filter((r) => r.titleMatched)
      .map((r) => ({
        sessionKey: r.sessionKey,
        title: r.title,
        source: r.source,
        projectId: r.projectId,
        projectName: r.projectName,
        updatedAt: r.updatedAt,
      }));
    const contentMatches = [];
    for (const r of results) {
      for (const hit of r.matches || []) {
        contentMatches.push({
          sessionKey: r.sessionKey,
          title: r.title,
          source: r.source,
          projectId: r.projectId,
          projectName: r.projectName,
          role: hit.role,
          timestamp: hit.timestamp,
          snippet: hit.snippet,
        });
      }
    }
    sendJson(res, 200, { ok: true, query: q, titleMatches, contentMatches });
    return true;
  }

  // GET /app/api/projects
  if (req.method === "GET" && pathname === "/app/api/projects") {
    sendJson(res, 200, {
      projects: projectsStore.listForOwner(owner),
      ungroupedDefaults: projectsStore.getUngroupedDefaults(owner),
    });
    return true;
  }

  // POST /app/api/projects/ungrouped-defaults (configure default chat settings for ungrouped chats)
  if (req.method === "POST" && pathname === "/app/api/projects/ungrouped-defaults") {
    const body = await readJsonBody(req);
    const defaults = await normalizeIncomingDefaults(body.defaults || body, owner, vmOpts);
    const saved = projectsStore.setUngroupedDefaults(owner, defaults);
    broadcastToOwner(owner, "sessions", { action: "projects_changed" });
    sendJson(res, 200, { ok: true, ungroupedDefaults: saved });
    return true;
  }

  // POST /app/api/projects (create custom project group)
  if (req.method === "POST" && pathname === "/app/api/projects") {
    const body = await readJsonBody(req);
    const defaults = await normalizeIncomingDefaults(body.defaults, owner, vmOpts);
    const project = projectsStore.create(owner, { name: body.name || "", defaults });
    broadcastToOwner(owner, "sessions", { action: "projects_changed", projectId: project.id });
    sendJson(res, 200, { ok: true, project, projects: projectsStore.listForOwner(owner) });
    return true;
  }

  // POST /app/api/projects/patch (rename or edit default workspace/model/thinkingLevel)
  if (req.method === "POST" && pathname === "/app/api/projects/patch") {
    const body = await readJsonBody(req);
    const id = String(body.id || "").trim();
    const defaults = body.defaults !== undefined ? await normalizeIncomingDefaults(body.defaults, owner, vmOpts) : undefined;
    const project = projectsStore.patch(id, owner, {
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(defaults !== undefined ? { defaults } : {}),
    });
    broadcastToOwner(owner, "sessions", { action: "projects_changed", projectId: project.id });
    sendJson(res, 200, { ok: true, project, projects: projectsStore.listForOwner(owner) });
    return true;
  }

  // POST /app/api/projects/delete (mode: 'dissolve' | 'with_chats')
  if (req.method === "POST" && pathname === "/app/api/projects/delete") {
    const body = await readJsonBody(req);
    const id = String(body.id || "").trim();
    const mode = body.mode === "with_chats" ? "with_chats" : "dissolve";
    const existing = projectsStore.getForOwner(id, owner);
    if (!existing) {
      sendJson(res, 404, { error: "проект не найден" });
      return true;
    }

    // Collect all owned sessions assigned to this project (stateStore + agyBackend)
    const targetKeys = new Set();
    for (const k of stateStore.listOwnedKeys(owner)) {
      const meta = stateStore.getSession(k);
      if (meta?.projectId === id) targetKeys.add(k);
    }
    for (const agySess of agyBackend.listSessionsForOwner(owner, stateStore)) {
      if (agySess.projectId === id) targetKeys.add(agySess.key);
    }

    let deletedSessionsCount = 0;
    if (mode === "with_chats") {
      for (const k of targetKeys) {
        if (!isSessionOwnedBy(k, owner, stateStore)) continue;
        activeRuns.delete(k);
        if (isAgySessionKey(k)) {
          agyBackend.deleteSession(k);
        } else {
          await gateway.request("sessions.delete", { key: k }).catch(() => {});
        }
        stateStore.deleteSession(k);
        deletedSessionsCount++;
      }
    } else {
      // dissolve: keep all chats intact, just remove their projectId
      for (const k of targetKeys) {
        stateStore.upsertSession(k, { owner, projectId: "" });
        if (isAgySessionKey(k)) agyBackend.patchSession(k, { projectId: "" });
      }
    }

    projectsStore.remove(id, owner);
    broadcastToOwner(owner, "sessions", { action: "projects_changed", projectId: id });
    sendJson(res, 200, {
      ok: true,
      mode,
      deletedSessionsCount,
      projects: projectsStore.listForOwner(owner),
    });
    return true;
  }

  // POST /app/api/sessions/move (assign or clear a session's projectId)
  if (req.method === "POST" && pathname === "/app/api/sessions/move") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const projectId = String(body.projectId || "").trim();
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    const existingMeta = stateStore.getSession(key);
    const isSideChat = Boolean(existingMeta?.sideChatOf || (isAgySessionKey(key) && agyBackend.getSession(key)?.sideChatOf));
    if (isSideChat) {
      sendJson(res, 400, { error: "Сайд-чат нельзя перенести в другой проект — он всегда под родительским чатом" });
      return true;
    }
    if (projectId && !projectsStore.getForOwner(projectId, owner)) {
      sendJson(res, 404, { error: "проект не найден" });
      return true;
    }
    stateStore.upsertSession(key, { owner, projectId });
    if (isAgySessionKey(key)) agyBackend.patchSession(key, { projectId });
    // Keep any child side-chats grouped under the same project as their parent
    for (const k of stateStore.listOwnedKeys(owner)) {
      const m = stateStore.getSession(k);
      if (m?.sideChatOf === key) {
        stateStore.upsertSession(k, { owner, projectId });
        if (isAgySessionKey(k)) agyBackend.patchSession(k, { projectId });
      }
    }
    broadcastToOwner(owner, "sessions", { action: "moved", sessionKey: key, projectId });
    sendJson(res, 200, { ok: true, sessionKey: key, projectId });
    return true;
  }

  return false;
}

async function normalizeIncomingDefaults(raw, owner, vmOpts) {
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  if (typeof raw.engine === "string") {
    const eng = raw.engine.trim().toLowerCase();
    if (eng === "" || eng === "openclaw" || eng === "agy") out.engine = eng;
  }
  if (typeof raw.model === "string") out.model = raw.model.trim().slice(0, 120);
  if (typeof raw.thinkingLevel === "string") out.thinkingLevel = raw.thinkingLevel.trim();
  if (typeof raw.mirrorTelegram === "boolean") out.mirrorTelegram = raw.mirrorTelegram;
  if (raw.workspace && typeof raw.workspace === "object") {
    if (raw.workspace.mode === "vm") {
      const resolved = await resolveVmPath(owner, String(raw.workspace.rootId || "personal"), String(raw.workspace.relPath || "."), vmOpts);
      out.workspace = {
        mode: "vm",
        rootId: resolved.root.id,
        relPath: resolved.relPath,
        absPath: resolved.absPath,
        name: resolved.relPath === "." ? resolved.root.label : resolved.relPath.split("/").pop(),
      };
    } else if (raw.workspace.mode === "pc") {
      out.workspace = {
        mode: "pc",
        ...(raw.workspace.name ? { name: String(raw.workspace.name).slice(0, 120) } : {}),
        ...(raw.workspace.deviceId ? { deviceId: String(raw.workspace.deviceId).slice(0, 80) } : {}),
        ...(raw.workspace.bindingId ? { bindingId: String(raw.workspace.bindingId).slice(0, 80) } : {}),
        ...(raw.workspace.deviceShortId ? { deviceShortId: String(raw.workspace.deviceShortId).slice(0, 24) } : {}),
        ...(raw.workspace.deviceLabel ? { deviceLabel: String(raw.workspace.deviceLabel).slice(0, 80) } : {}),
        ...(raw.workspace.localPath ? { localPath: String(raw.workspace.localPath).slice(0, 300) } : {}),
      };
    } else {
      out.workspace = { mode: "none" };
    }
  }
  return out;
}
