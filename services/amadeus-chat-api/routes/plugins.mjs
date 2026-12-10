import { sendJson } from "./helpers.mjs";

export async function handlePluginRoutes({
  req,
  res,
  pathname,
  urlObj,
  pluginsRegistry,
}) {
  if (!pathname.startsWith("/app/api/plugins")) return false;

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
