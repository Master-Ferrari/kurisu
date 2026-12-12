import { pluginDb } from "../plugin-db.mjs";
import { readJsonBody, sendJson } from "./helpers.mjs";

export async function handlePluginRoutes({
  req,
  res,
  pathname,
  urlObj,
  pluginsRegistry,
  pluginMcps,
  owner,
  dbRoot,
}) {
  if (!pathname.startsWith("/app/api/plugins")) return false;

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

  if (req.method === "POST" && pathname === "/app/api/plugins/db") {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    try {
      const request = await readJsonBody(req, 2 * 1024 * 1024);
      sendJson(res, 200, await pluginDb(dbRoot, owner, request));
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.status ? err.message : "ошибка базы плагина", usage: err.usage });
    }
    return true;
  }

  // GET /app/api/plugins — shared catalog (name, author, updatedAt)
  if (req.method === "GET" && pathname === "/app/api/plugins") {
    sendJson(res, 200, { ok: true, plugins: pluginsRegistry.list() });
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
