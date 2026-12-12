import { readFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { pluginDb, sharedPluginDb } from "../plugin-db.mjs";
import { readJsonBody, sendJson } from "./helpers.mjs";

export async function handlePluginRoutes({
  req,
  res,
  pathname,
  urlObj,
  pluginsRegistry,
  adminService,
  resolveOwnerUsername,
  eventBus,
  pluginMcps,
  owner,
  dbRoot,
  distRoot = "/opt/kurisu-connect/dist",
}) {
  if (!pathname.startsWith("/app/api/plugins")) return false;

  // This directory is populated by the operator, never by the JS publishing API.
  const helper = /^\/app\/api\/plugins\/native\/([a-z0-9][a-z0-9_-]{1,39}-v1-(?:windows-amd64|darwin-amd64|darwin-arm64)\.bin)$/.exec(pathname);
  if (helper && (req.method === "HEAD" || req.method === "GET")) {
    try {
      const bytes = await readFile(path.join(distRoot, "native", helper[1]));
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": bytes.length,
        "X-Content-Type-Options": "nosniff",
        "X-Amadeus-SHA256": createHash("sha256").update(bytes).digest("hex"),
        "Cache-Control": "private, no-store",
      });
      res.end(req.method === "HEAD" ? undefined : bytes);
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      sendJson(res, 404, { error: "нет сборки программы" });
    }
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/plugins/mcp") {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    try {
      const request = await readJsonBody(req, 2 * 1024 * 1024);
      sendJson(res, 200, pluginMcps.api(owner, request));
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.status ? err.message : "ошибка мсп плагина" });
    }
    return true;
  }

  const sharedDb = pathname === "/app/api/plugins/db/shared";
  if (req.method === "POST" && (sharedDb || pathname === "/app/api/plugins/db")) {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    try {
      const request = await readJsonBody(req, 2 * 1024 * 1024);
      const run = sharedDb ? sharedPluginDb : pluginDb;
      sendJson(res, 200, await run(dbRoot, owner, request));
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.status ? err.message : "ошибка базы плагина", usage: err.usage });
    }
    return true;
  }

  if (req.method === "POST" && ["/app/api/plugins/publish", "/app/api/plugins/unpublish"].includes(pathname)) {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    const body = await readJsonBody(req, 4 * 1024 * 1024);
    if (body?.owner !== owner) {
      sendJson(res, 403, { error: "сменился аккаунт" });
      return true;
    }
    const id = String(body.id || "").trim().toLowerCase();
    let result;
    if (pathname === "/app/api/plugins/publish") {
      const authorName = await resolveOwnerUsername(owner);
      result = pluginsRegistry.publish({
        id, name: body.name, description: body.description, code: body.code, owner, authorName,
        createOnly: true, expectedSha256: body.sha256,
      });
    } else {
      result = pluginsRegistry.remove(id, {
        owner, isAdmin: adminService.isAdmin(owner), expectedVersion: body.version ?? null,
      });
    }
    eventBus.broadcastAll("plugins", { action: "catalog_changed" });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  // GET /app/api/plugins — shared catalog
  if (req.method === "GET" && pathname === "/app/api/plugins") {
    const isAdmin = adminService.isAdmin(owner);
    const plugins = pluginsRegistry.list().map(plugin => ({
      ...plugin,
      canUnpublish: plugin.authorOwner === owner || isAdmin,
      version: plugin.updatedAt + ":" + plugin.sha256,
    }));
    sendJson(res, 200, { ok: true, plugins });
    return true;
  }

  // GET /app/api/plugins/bundle?id=... — download JS module for installation on client device
  if (req.method === "GET" && pathname === "/app/api/plugins/bundle") {
    const id = String(urlObj.searchParams.get("id") || "").trim().toLowerCase();
    const plugin = pluginsRegistry.get(id);
    if (!plugin) {
      sendJson(res, 404, { ok: false, error: "плагин не найден" });
      return true;
    }
    sendJson(res, 200, { ok: true, plugin });
    return true;
  }

  return false;
}
