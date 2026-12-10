import { MAX_PLUGIN_CODE_BYTES } from "../public/modules/plugin-rules.js";
import { readJsonBody, sendJson } from "./helpers.mjs";

const MAX_PUBLISH_BODY_BYTES = MAX_PLUGIN_CODE_BYTES * 2;

export async function handlePluginRoutes({
  req,
  res,
  pathname,
  urlObj,
  owner,
  adminService,
  pluginsRegistry,
  resolveOwnerUsername,
}) {
  if (!pathname.startsWith("/app/api/plugins")) return false;

  const isAdmin = Boolean(adminService?.isAdmin?.(owner));

  // GET /app/api/plugins — shared catalog for friends
  if (req.method === "GET" && pathname === "/app/api/plugins") {
    const data = pluginsRegistry.list({ viewerOwner: owner, isAdmin });
    sendJson(res, 200, { ok: true, ...data });
    return true;
  }

  // GET /app/api/plugins/bundle?id=...&install=1 — download ES module code & manifest
  if (req.method === "GET" && pathname === "/app/api/plugins/bundle") {
    const id = String(urlObj.searchParams.get("id") || "").trim();
    const recordInstall = urlObj.searchParams.get("install") === "1";
    const plugin = pluginsRegistry.getBundle(id, {
      viewerOwner: owner,
      isAdmin,
      recordInstall,
    });
    sendJson(res, 200, { ok: true, plugin });
    return true;
  }

  // POST /app/api/plugins/validate — dry-run design & publication validator
  if (req.method === "POST" && pathname === "/app/api/plugins/validate") {
    const body = await readJsonBody(req, MAX_PUBLISH_BODY_BYTES);
    const code = typeof body?.code === "string" ? body.code : "";
    const result = pluginsRegistry.validateDraft(code, { viewerOwner: owner, isAdmin });
    sendJson(res, 200, { ok: true, validation: result });
    return true;
  }

  // POST /app/api/plugins/publish — publish or update plugin on shared marketplace
  if (req.method === "POST" && pathname === "/app/api/plugins/publish") {
    const body = await readJsonBody(req, MAX_PUBLISH_BODY_BYTES);
    const code = typeof body?.code === "string" ? body.code : "";
    const authorName = (await resolveOwnerUsername?.(owner)) || owner;
    try {
      const published = pluginsRegistry.publish({
        code,
        owner,
        authorName,
        isAdmin,
      });
      sendJson(res, 200, { ok: true, ...published });
    } catch (err) {
      if (err?.validation) {
        sendJson(res, err.status || 400, {
          ok: false,
          error: err.message,
          validation: err.validation,
        });
        return true;
      }
      throw err;
    }
    return true;
  }

  // POST /app/api/plugins/delete — remove plugin from shared marketplace (author or admin)
  if (req.method === "POST" && pathname === "/app/api/plugins/delete") {
    const body = await readJsonBody(req);
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    const out = pluginsRegistry.remove(id, { owner, isAdmin });
    sendJson(res, 200, { ok: true, ...out });
    return true;
  }

  return false;
}
