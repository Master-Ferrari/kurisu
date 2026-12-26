import { isLegacySessionKey } from "../legacy-reader.mjs";
import { filterAllowedWorkspace, normalizeSessionMcps, normalizeWorkspaceSpec, normalizeWsRelPath } from "../sandbox.mjs";
import { resolveVmPath } from "../vm-browser.mjs";
import { readJsonBody, sendJson } from "./helpers.mjs";

export async function handleProjectRoutes({
  req,
  res,
  pathname,
  urlObj,
  owner,
  db,
  legacyReader = null,
  selfChat,
  chatOrchestrator,
  projectsStore,
  workspaces = null,
  adminService = null,
  vmOpts,
  eventBus,
}) {
  const isAdmin = Boolean(adminService?.isAdmin?.(owner));
  const allowVm = Boolean(adminService?.getRights?.(owner)?.exec);
  const sanitizeProject = (p) =>
    p && p.defaults ? { ...p, defaults: { ...p.defaults, workspace: filterAllowedWorkspace(p.defaults.workspace, { isAdmin, allowVm }) } } : p;
  const sanitizeDefaults = (d) =>
    d && typeof d === "object" ? { ...d, workspace: filterAllowedWorkspace(d.workspace, { isAdmin, allowVm }) } : d;
  // GET /app/api/search/dialogs?q=...
  if (req.method === "GET" && pathname === "/app/api/search/dialogs") {
    const q = String(urlObj?.searchParams?.get("q") || "").trim();
    if (!q) {
      sendJson(res, 200, { ok: true, query: "", titleMatches: [], contentMatches: [] });
      return true;
    }
    const selfHistory = selfChat.getHistory(owner);
    const v3Hits = db.searchDialogs(owner, q, { selfChatHistory: selfHistory });
    const legHits = legacyReader
      ? legacyReader.searchDialogs(owner, q, { overridesMap: db.getLegacyOverridesMap(owner) })
      : { titleMatches: [], contentMatches: [] };
    sendJson(res, 200, {
      ok: true,
      query: q,
      titleMatches: [...v3Hits.titleMatches, ...legHits.titleMatches].slice(0, 30),
      contentMatches: [...v3Hits.contentMatches, ...legHits.contentMatches].slice(0, 30),
    });
    return true;
  }

  // GET /app/api/projects
  if (req.method === "GET" && pathname === "/app/api/projects") {
    sendJson(res, 200, {
      projects: projectsStore.listForOwner(owner).map(sanitizeProject),
      ungroupedDefaults: sanitizeDefaults(projectsStore.getUngroupedDefaults(owner)),
      projectOrder: projectsStore.getProjectOrder(owner),
    });
    return true;
  }

  // POST /app/api/projects/order
  if (req.method === "POST" && pathname === "/app/api/projects/order") {
    const body = await readJsonBody(req);
    const rawOrder = Array.isArray(body.order)
      ? body.order
      : Array.isArray(body.projectOrder)
        ? body.projectOrder
        : null;
    if (!rawOrder) {
      sendJson(res, 400, { error: "order must be an array" });
      return true;
    }
    const projectOrder = projectsStore.setProjectOrder(owner, rawOrder);
    eventBus.broadcast(owner, "sessions", {
      action: "project_order_changed",
      projectOrder,
      clientId: String(body.clientId || ""),
    });
    sendJson(res, 200, { ok: true, projectOrder });
    return true;
  }

  // POST /app/api/projects/ungrouped-defaults
  if (req.method === "POST" && pathname === "/app/api/projects/ungrouped-defaults") {
    const body = await readJsonBody(req);
    const defaults = await normalizeIncomingDefaults(body.defaults || body, owner, vmOpts, isAdmin, allowVm, workspaces);
    const saved = projectsStore.setUngroupedDefaults(owner, defaults);
    eventBus.broadcast(owner, "sessions", { action: "projects_changed" });
    sendJson(res, 200, { ok: true, ungroupedDefaults: saved });
    return true;
  }

  // POST /app/api/projects
  if (req.method === "POST" && pathname === "/app/api/projects") {
    const body = await readJsonBody(req);
    const defaults = await normalizeIncomingDefaults(body.defaults, owner, vmOpts, isAdmin, allowVm, workspaces);
    const project = projectsStore.create(owner, {
      name: body.name || "",
      defaults,
      introWords: body.introWords,
      subchatIntroWords: body.subchatIntroWords,
      introChatMode: body.introChatMode,
      introSubchatMode: body.introSubchatMode,
    });
    eventBus.broadcast(owner, "sessions", { action: "projects_changed", projectId: project.id });
    sendJson(res, 200, { ok: true, project, projects: projectsStore.listForOwner(owner).map(sanitizeProject) });
    return true;
  }

  // POST /app/api/projects/patch
  if (req.method === "POST" && pathname === "/app/api/projects/patch") {
    const body = await readJsonBody(req);
    const id = String(body.id || "").trim();
    const defaults =
      body.defaults !== undefined
        ? await normalizeIncomingDefaults(body.defaults, owner, vmOpts, isAdmin, allowVm, workspaces)
        : undefined;
    const project = projectsStore.patch(id, owner, {
      introWords: body.introWords,
      subchatIntroWords: body.subchatIntroWords,
      introChatMode: body.introChatMode,
      introSubchatMode: body.introSubchatMode,
      ...(typeof body.name === "string" ? { name: body.name } : {}),
      ...(defaults !== undefined ? { defaults } : {}),
    });
    eventBus.broadcast(owner, "sessions", { action: "projects_changed", projectId: project.id });
    sendJson(res, 200, { ok: true, project, projects: projectsStore.listForOwner(owner).map(sanitizeProject) });
    return true;
  }

  // POST /app/api/projects/delete
  if (req.method === "POST" && pathname === "/app/api/projects/delete") {
    const body = await readJsonBody(req);
    const id = String(body.id || "").trim();
    const mode = body.mode === "with_chats" ? "with_chats" : "dissolve";
    const existing = projectsStore.getForOwner(id, owner);
    if (!existing) {
      sendJson(res, 404, { error: "проект не найден" });
      return true;
    }

    let deletedSessionsCount = 0;
    if (mode === "with_chats") {
      const ownedInProj = db
        .listSessionsForOwner(owner)
        .filter((s) => s.projectId === id);
      for (const s of ownedInProj) {
        chatOrchestrator.queuedTurns.discard(s.key, owner);
        await chatOrchestrator.abortTurn(s.key, owner).catch(() => {});
      }
      const deletedKeys = db.deleteSessionsByProject(owner, id);
      deletedSessionsCount = deletedKeys.length;
      if (legacyReader) {
        const legInProj = legacyReader
          .listSessionsForOwner(owner, { overridesMap: db.getLegacyOverridesMap(owner) })
          .filter((s) => s.projectId === id);
        for (const ls of legInProj) {
          db.upsertLegacyOverride(owner, ls.key, { hidden: true });
          deletedSessionsCount += 1;
        }
      }
    } else {
      db.clearProjectFromSessions(owner, id);
      if (legacyReader) {
        const legInProj = legacyReader
          .listSessionsForOwner(owner, { overridesMap: db.getLegacyOverridesMap(owner) })
          .filter((s) => s.projectId === id);
        for (const ls of legInProj) {
          db.upsertLegacyOverride(owner, ls.key, { projectId: "" });
        }
      }
    }

    projectsStore.remove(id, owner);
    eventBus.broadcast(owner, "sessions", { action: "projects_changed", projectId: id });
    sendJson(res, 200, {
      ok: true,
      mode,
      deletedSessionsCount,
      projects: projectsStore.listForOwner(owner).map(sanitizeProject),
      projectOrder: projectsStore.getProjectOrder(owner),
    });
    return true;
  }

  // POST /app/api/sessions/move
  if (req.method === "POST" && pathname === "/app/api/sessions/move") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    const projectId = String(body.projectId || "").trim();
    if (projectId && !projectsStore.getForOwner(projectId, owner)) {
      sendJson(res, 404, { error: "проект не найден" });
      return true;
    }
    if (isLegacySessionKey(key)) {
      db.upsertLegacyOverride(owner, key, { projectId });
      eventBus.broadcast(owner, "sessions", { action: "moved", sessionKey: key, projectId });
      sendJson(res, 200, { ok: true, sessionKey: key, projectId });
      return true;
    }
    const sess = db.getSession(key, owner);
    if (!sess) {
      sendJson(res, 404, { error: "Диалог не найден" });
      return true;
    }
    db.patchSession(key, owner, { projectId, touchUpdatedAt: false });
    eventBus.broadcast(owner, "sessions", { action: "moved", sessionKey: key, projectId });
    sendJson(res, 200, { ok: true, sessionKey: key, projectId });
    return true;
  }

  return false;
}

async function normalizeIncomingDefaults(raw, owner, vmOpts, isAdmin = false, allowVm = false, workspaces = null) {
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  if (typeof raw.nodeId === "string") out.nodeId = raw.nodeId.trim().slice(0, 60);
  if (typeof raw.engine === "string") {
    const eng = raw.engine.trim().toLowerCase();
    if (eng === "" || eng === "openclaw" || eng === "codex" || eng === "agy" || eng === "claude") {
      out.engine = eng === "openclaw" ? "codex" : eng;
    }
  }
  if (typeof raw.model === "string") out.model = raw.model.trim().slice(0, 120);
  if (typeof raw.thinkingLevel === "string") out.thinkingLevel = raw.thinkingLevel.trim();
  if (typeof raw.mirrorTelegram === "boolean") out.mirrorTelegram = raw.mirrorTelegram;
  if (typeof raw.readIntroWords === "boolean") out.readIntroWords = raw.readIntroWords;
  if (typeof raw.readOnly === "boolean") out.readOnly = raw.readOnly;
  if (typeof raw.autoApprove === "boolean") out.autoApprove = raw.autoApprove;
  if (out.readOnly === true) out.autoApprove = false;
  if (Array.isArray(raw.mcps)) out.mcps = normalizeSessionMcps(raw.mcps);
  if (raw.workspace && typeof raw.workspace === "object") {
    if (raw.workspace.mode === "multi" && Array.isArray(raw.workspace.items)) {
      const resolvedItems = [];
      for (const item of raw.workspace.items) {
        if (!item || typeof item !== "object" || item.mode === "multi" || item.mode === "none") continue;
        const sub = await normalizeIncomingDefaults({ workspace: item }, owner, vmOpts, isAdmin, allowVm, workspaces);
        if (sub.workspace && sub.workspace.mode !== "none") resolvedItems.push(sub.workspace);
      }
      out.workspace = normalizeWorkspaceSpec({ mode: "multi", items: resolvedItems });
      return out;
    }
    if (raw.workspace.mode === "host") {
      if (!isAdmin) {
        throw Object.assign(new Error("среда vm Amadeus доступна только администраторам"), { status: 403 });
      }
      out.workspace = { mode: "host", name: "vm Amadeus" };
    } else if (raw.workspace.mode === "vm") {
      if (!allowVm) {
        throw Object.assign(new Error("среда сервер Amadeus доступна только пользователям с правом exec вм"), { status: 403 });
      }
      const resolved = await resolveVmPath(
        owner,
        String(raw.workspace.rootId || "personal"),
        String(raw.workspace.relPath || "."),
        vmOpts
      );
      out.workspace = {
        mode: "vm",
        rootId: resolved.root.id,
        relPath: resolved.relPath,
        absPath: resolved.absPath,
        name:
          resolved.relPath === "."
            ? resolved.root.label
            : resolved.relPath.split("/").pop(),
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
        ...(raw.workspace.shareId ? { shareId: String(raw.workspace.shareId).slice(0, 80) } : {}),
      };
    } else if (raw.workspace.mode === "ws") {
      const wsId = String(raw.workspace.wsId || "").trim();
      if (!/^ws[1-9]\d{0,5}$/.test(wsId)) {
        throw Object.assign(new Error("некорректный идентификатор среды"), { status: 400 });
      }
      const relPath = normalizeWsRelPath(raw.workspace.relPath ?? ".");
      if (relPath === null) {
        throw Object.assign(new Error("некорректный путь папки в среде"), { status: 400 });
      }
      if (workspaces?.inspect && !workspaces.inspect(owner, wsId)) {
        throw Object.assign(new Error(`нет доступа к среде ${wsId}`), { status: 403 });
      }
      const fallbackName = relPath === "." ? (raw.workspace.name || "projects") : relPath.split("/").pop();
      const wsInfo = workspaces?.inspect ? workspaces.inspect(owner, wsId) : null;
      const label = String(wsInfo?.name || raw.workspace.label || wsId).slice(0, 80);
      out.workspace = {
        mode: "ws",
        wsId,
        relPath,
        name: String(raw.workspace.name || fallbackName).slice(0, 120),
        ...(label ? { label } : {}),
      };
    } else {
      out.workspace = { mode: "none" };
    }
  }
  return out;
}
