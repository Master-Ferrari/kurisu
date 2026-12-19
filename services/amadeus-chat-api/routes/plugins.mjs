import fs from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { pluginDb, readSharedPluginDbAudit, sharedPluginDb } from "../plugin-db.mjs";
import { defaultPluginLlm } from "../plugin-llm.mjs";
import {
  MAX_PLUGIN_MEDIA_FILE_BYTES,
  pluginMedia,
  readSharedPluginMediaAudit,
  sharedPluginMedia,
} from "../plugin-media.mjs";
import { MAX_NATIVE_BIN_BYTES, MAX_PLUGIN_ASSET_BYTES } from "../plugins-registry.mjs";
import { readJsonBody, sendJson } from "./helpers.mjs";

function parseByteRange(rangeHeader, totalSize) {
  if (typeof rangeHeader !== "string" || !rangeHeader.trim()) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return { invalid: true };
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return { invalid: true };
  if (totalSize <= 0) return { invalid: true };
  let start;
  let end;
  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? totalSize - 1 : Number(rawEnd);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
      return { invalid: true };
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end };
}

function sendBinaryResource(req, res, { filePath = null, bytes = null, size, mime, sha256 = "", immutable = false }) {
  const totalSize = Number(size ?? bytes?.length ?? 0);
  const etag = sha256 ? `"${sha256}"` : "";
  const baseHeaders = {
    "Content-Type": mime || "application/octet-stream",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": immutable ? "private, max-age=31536000, immutable" : "private, no-cache",
    ...(etag ? { ETag: etag, "X-Amadeus-SHA256": sha256 } : {}),
  };

  if (etag && req.headers["if-none-match"] === etag && !req.headers.range) {
    res.writeHead(304, baseHeaders);
    res.end();
    return;
  }

  const parsedRange = parseByteRange(req.headers.range, totalSize);
  if (parsedRange?.invalid) {
    res.writeHead(416, { ...baseHeaders, "Content-Range": `bytes */${totalSize}` });
    res.end();
    return;
  }

  const isPartial = Boolean(parsedRange);
  const start = isPartial ? parsedRange.start : 0;
  const end = isPartial ? parsedRange.end : Math.max(0, totalSize - 1);
  const length = totalSize === 0 ? 0 : end - start + 1;

  res.writeHead(isPartial ? 206 : 200, {
    ...baseHeaders,
    "Content-Length": String(length),
    ...(isPartial ? { "Content-Range": `bytes ${start}-${end}/${totalSize}` } : {}),
  });

  if (req.method === "HEAD" || length === 0) {
    res.end();
    return;
  }

  if (bytes) {
    res.end(isPartial ? bytes.subarray(start, end + 1) : bytes);
    return;
  }

  const stream = fs.createReadStream(filePath, isPartial ? { start, end } : undefined);
  stream.on("error", () => {
    try {
      res.destroy();
    } catch {}
  });
  stream.pipe(res);
}

function decodeRelativeAssetUrlPath(encodedTail) {
  try {
    return encodedTail
      .split("/")
      .map((seg) => decodeURIComponent(seg))
      .join("/");
  } catch {
    return "";
  }
}

function readRawBody(req, maxBytes = MAX_NATIVE_BIN_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        fail(Object.assign(new Error(`размер файла превышает ${Math.round(maxBytes / (1024 * 1024))} МиБ`), { status: 413 }));
        req.resume?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
    req.on("error", fail);
  });
}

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
  mediaRoot = null,
  pluginLlm = defaultPluginLlm,
  distRoot = "/opt/kurisu-connect/dist",
}) {
  if (!pathname.startsWith("/app/api/plugins")) return false;

  const resolveActor = async () => ({
    owner: String(owner),
    username: resolveOwnerUsername ? await resolveOwnerUsername(owner) : null,
    isAdmin: Boolean(adminService?.isAdmin?.(owner)),
  });

  // --- Static plugin assets (amadeus.assets) ---
  // GET /app/api/plugins/assets?id=<id>&source=<auto|local|catalog>
  if (req.method === "GET" && pathname === "/app/api/plugins/assets") {
    const id = String(urlObj?.searchParams?.get("id") || "").trim().toLowerCase();
    const source = String(urlObj?.searchParams?.get("source") || "auto").trim().toLowerCase();
    const result = pluginsRegistry?.listAssets
      ? pluginsRegistry.listAssets(id, { owner, source })
      : { assets: [], totalBytes: 0, maxTotalBytes: 0, maxCount: 0 };
    sendJson(res, 200, { ok: true, id, ...result });
    return true;
  }

  // POST /app/api/plugins/assets/upload?id=<id>&path=<relPath>&scope=<local|catalog>[&mime=...]
  if (req.method === "POST" && pathname === "/app/api/plugins/assets/upload") {
    if (!pluginsRegistry?.saveAsset) {
      sendJson(res, 503, { error: "реестр плагинов недоступен" });
      return true;
    }
    try {
      const id = String(urlObj?.searchParams?.get("id") || "").trim().toLowerCase();
      const assetPath = String(urlObj?.searchParams?.get("path") || "").trim();
      const scope = String(urlObj?.searchParams?.get("scope") || "local").trim().toLowerCase();
      const mime = String(urlObj?.searchParams?.get("mime") || req.headers["content-type"] || "").trim();
      const bytes = await readRawBody(req, MAX_PLUGIN_ASSET_BYTES);
      const saved = pluginsRegistry.saveAsset({
        id,
        assetPath,
        bytes,
        mime,
        owner,
        scope,
        isAdmin: Boolean(adminService?.isAdmin?.(owner)),
      });
      if (saved.scope === "catalog") {
        eventBus?.broadcastAll?.("plugins", { action: "catalog_changed" });
      }
      sendJson(res, 200, { ok: true, asset: saved });
    } catch (err) {
      sendJson(res, err.status || 400, { error: err?.message || "не удалось загрузить ассет" });
    }
    return true;
  }

  // POST /app/api/plugins/assets/delete
  if (req.method === "POST" && pathname === "/app/api/plugins/assets/delete") {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    try {
      const body = await readJsonBody(req, 64 * 1024);
      if (body?.owner !== owner) {
        sendJson(res, 403, { error: "сменился аккаунт" });
        return true;
      }
      const result = pluginsRegistry.deleteAsset({
        id: body.id,
        assetPath: body.path,
        owner,
        scope: body.scope === "catalog" ? "catalog" : "local",
        isAdmin: Boolean(adminService?.isAdmin?.(owner)),
      });
      if (result.scope === "catalog") {
        eventBus?.broadcastAll?.("plugins", { action: "catalog_changed" });
      }
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, err.status || 400, { error: err?.message || "не удалось удалить ассет" });
    }
    return true;
  }

  // GET / HEAD /app/api/plugins/assets/<id>/<relPath...>
  const assetMatch = /^\/app\/api\/plugins\/assets\/([a-z0-9][a-z0-9_-]{1,39})\/(.+)$/.exec(pathname);
  if (assetMatch && (req.method === "GET" || req.method === "HEAD")) {
    const [, pluginId, encodedTail] = assetMatch;
    const relPath = decodeRelativeAssetUrlPath(encodedTail);
    const source = String(urlObj?.searchParams?.get("source") || "auto").trim().toLowerCase();
    const versionParam = String(urlObj?.searchParams?.get("v") || "").trim();
    const found = pluginsRegistry?.readAsset
      ? pluginsRegistry.readAsset({ id: pluginId, assetPath: relPath, owner, source })
      : null;
    if (!found) {
      sendJson(res, 404, { error: "ассет плагина не найден" });
      return true;
    }
    sendBinaryResource(req, res, {
      filePath: found.filePath,
      bytes: found.bytes,
      size: found.size,
      mime: found.mime,
      sha256: found.sha256,
      immutable: Boolean(versionParam && versionParam === found.sha256),
    });
    return true;
  }

  // --- Runtime plugin media (amadeus.media.cloud / amadeus.media.shared) ---
  if (pathname.startsWith("/app/api/plugins/media/")) {
    const isShared = pathname.startsWith("/app/api/plugins/media/shared/");
    const subPath = isShared
      ? pathname.slice("/app/api/plugins/media/shared/".length)
      : pathname.slice("/app/api/plugins/media/".length);
    const runMedia = isShared ? sharedPluginMedia : pluginMedia;

    if (req.method === "GET" && isShared && subPath === "audit") {
      if (!adminService?.isAdmin?.(owner)) {
        sendJson(res, 403, { error: "просмотр аудита доступен только админу" });
        return true;
      }
      try {
        const id = String(urlObj?.searchParams?.get("id") || "").trim().toLowerCase();
        const limit = Number(urlObj?.searchParams?.get("limit") || 100);
        const entries = await readSharedPluginMediaAudit(mediaRoot, id, { limit });
        sendJson(res, 200, { ok: true, id, entries });
      } catch (err) {
        sendJson(res, err.status || 500, { error: err.status ? err.message : "ошибка чтения аудита медиа" });
      }
      return true;
    }

    if (req.method === "GET" && (subPath === "list" || subPath === "usage")) {
      try {
        const id = String(urlObj?.searchParams?.get("id") || "").trim().toLowerCase();
        const expectedOwner = urlObj?.searchParams?.get("owner");
        const prefix = urlObj?.searchParams?.get("prefix") || "";
        const data = await runMedia(mediaRoot, owner, {
          action: subPath,
          id,
          prefix,
          ...(expectedOwner !== null ? { expectedOwner } : {}),
        });
        sendJson(res, 200, { ok: true, ...data });
      } catch (err) {
        sendJson(res, err.status || 500, { error: err.status ? err.message : "ошибка хранилища медиа", usage: err.usage });
      }
      return true;
    }

    if ((req.method === "PUT" || req.method === "POST") && subPath === "put") {
      try {
        const id = String(urlObj?.searchParams?.get("id") || "").trim().toLowerCase();
        const key = String(urlObj?.searchParams?.get("key") || "").trim();
        const mime = String(urlObj?.searchParams?.get("mime") || req.headers["content-type"] || "").trim();
        const expectedOwner = urlObj?.searchParams?.get("owner") ?? req.headers["x-amadeus-expected-owner"];
        if (!expectedOwner) {
          sendJson(res, 403, { error: "сменился аккаунт" });
          return true;
        }
        const bytes = await readRawBody(req, MAX_PLUGIN_MEDIA_FILE_BYTES);
        const actor = await resolveActor();
        const data = await runMedia(
          mediaRoot,
          owner,
          {
            action: "put",
            id,
            key,
            bytes,
            mime,
            expectedOwner,
          },
          { actor }
        );
        sendJson(res, 200, { ok: true, ...data });
      } catch (err) {
        sendJson(res, err.status || 500, { error: err.status ? err.message : "ошибка записи медиа", usage: err.usage });
      }
      return true;
    }

    if (req.method === "POST" && subPath === "delete") {
      if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
        sendJson(res, 415, { error: "ожидается JSON" });
        return true;
      }
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const actor = await resolveActor();
        const data = await runMedia(
          mediaRoot,
          owner,
          {
            action: "delete",
            id: body?.id,
            key: body?.key,
            expectedOwner: body?.owner,
          },
          { actor }
        );
        sendJson(res, 200, { ok: true, ...data });
      } catch (err) {
        sendJson(res, err.status || 500, { error: err.status ? err.message : "ошибка удаления медиа", usage: err.usage });
      }
      return true;
    }

    const fileMatch = /^file\/([a-z0-9][a-z0-9_-]{1,39})\/(.+)$/.exec(subPath);
    if (fileMatch && (req.method === "GET" || req.method === "HEAD")) {
      const [, pluginId, encodedKey] = fileMatch;
      const key = decodeRelativeAssetUrlPath(encodedKey);
      const versionParam = String(urlObj?.searchParams?.get("v") || "").trim();
      try {
        const found = await runMedia(mediaRoot, owner, { action: "get", id: pluginId, key });
        if (!found) {
          sendJson(res, 404, { error: "медиафайл не найден" });
          return true;
        }
        sendBinaryResource(req, res, {
          filePath: found.filePath,
          size: found.size,
          mime: found.mime,
          sha256: found.sha256,
          immutable: Boolean(versionParam && versionParam === found.sha256),
        });
      } catch (err) {
        sendJson(res, err.status || 500, { error: err.status ? err.message : "ошибка чтения медиа" });
      }
      return true;
    }
  }

  // GET /app/api/plugins/native/info?id=<id>&source=<local|catalog|auto>
  if (req.method === "GET" && pathname === "/app/api/plugins/native/info") {
    const id = String(urlObj?.searchParams?.get("id") || "").trim().toLowerCase();
    const source = String(urlObj?.searchParams?.get("source") || "auto").trim().toLowerCase();
    const binaries = pluginsRegistry?.listNativeBinaries
      ? pluginsRegistry.listNativeBinaries(id, { owner, source, distRoot })
      : {};
    sendJson(res, 200, { ok: true, id, binaries });
    return true;
  }

  // POST /app/api/plugins/native/upload?id=<id>&target=<target>&scope=<local|catalog>
  if (req.method === "POST" && pathname === "/app/api/plugins/native/upload") {
    if (!pluginsRegistry?.saveNativeBinary) {
      sendJson(res, 503, { error: "реестр плагинов недоступен" });
      return true;
    }
    try {
      const id = String(urlObj?.searchParams?.get("id") || "").trim().toLowerCase();
      const target = String(urlObj?.searchParams?.get("target") || "").trim().toLowerCase();
      const scope = String(urlObj?.searchParams?.get("scope") || "local").trim().toLowerCase();
      const bytes = await readRawBody(req, MAX_NATIVE_BIN_BYTES);
      const saved = pluginsRegistry.saveNativeBinary({
        id,
        target,
        bytes,
        owner,
        scope,
        isAdmin: Boolean(adminService?.isAdmin?.(owner)),
      });
      if (saved.scope === "catalog") {
        eventBus?.broadcastAll?.("plugins", { action: "catalog_changed" });
      }
      sendJson(res, 200, { ok: true, binary: saved });
    } catch (err) {
      sendJson(res, err.status || 400, { error: err?.message || "не удалось загрузить программу" });
    }
    return true;
  }

  // GET / HEAD /app/api/plugins/native/<id>-v1-<target>.bin
  const helper = /^\/app\/api\/plugins\/native\/([a-z0-9][a-z0-9_-]{1,39})-v1-(windows-amd64|darwin-amd64|darwin-arm64)\.bin$/.exec(pathname);
  if (helper && (req.method === "HEAD" || req.method === "GET")) {
    const [, pluginId, target] = helper;
    const source = String(urlObj?.searchParams?.get("source") || "auto").trim().toLowerCase();
    try {
      let bytes;
      let sha256;
      if (pluginsRegistry?.readNativeBinary) {
        const found = pluginsRegistry.readNativeBinary({ id: pluginId, target, owner, source, distRoot });
        if (found) {
          bytes = found.bytes;
          sha256 = found.sha256;
        }
      } else {
        bytes = await readFile(path.join(distRoot, "native", `${pluginId}-v1-${target}.bin`));
        sha256 = createHash("sha256").update(bytes).digest("hex");
      }
      if (!bytes) {
        sendJson(res, 404, { error: "нет сборки программы" });
        return true;
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": bytes.length,
        "X-Content-Type-Options": "nosniff",
        "X-Amadeus-SHA256": sha256,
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

  if (req.method === "GET" && pathname === "/app/api/plugins/db/shared/audit") {
    if (!adminService?.isAdmin?.(owner)) {
      sendJson(res, 403, { error: "просмотр аудита доступен только админу" });
      return true;
    }
    try {
      const id = String(urlObj?.searchParams?.get("id") || "").trim().toLowerCase();
      const limit = Number(urlObj?.searchParams?.get("limit") || 100);
      const entries = await readSharedPluginDbAudit(dbRoot, id, { limit });
      sendJson(res, 200, { ok: true, id, entries });
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.status ? err.message : "ошибка чтения аудита базы" });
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
      const actor = request?.action === "query" ? await resolveActor() : null;
      const result = sharedDb
        ? await sharedPluginDb(dbRoot, owner, request, actor)
        : await pluginDb(dbRoot, owner, request, undefined, undefined, actor);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.status ? err.message : "ошибка базы плагина", usage: err.usage });
    }
    return true;
  }

  if (req.method === "GET" && pathname === "/app/api/plugins/llm/models") {
    const controller = new AbortController();
    res.once?.("close", () => controller.abort());
    try {
      const force = urlObj?.searchParams?.get("refresh") === "1";
      const result = await pluginLlm.listModels({ force, signal: controller.signal });
      if (!res.destroyed) sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      if (!res.destroyed) {
        sendJson(res, err.status || 502, {
          error: err.status ? err.message : "ошибка получения моделей llm",
          ...(err.rateLimit ? { rateLimit: err.rateLimit } : {}),
          ...(err.retryAfterSec !== undefined ? { retryAfterSec: err.retryAfterSec } : {}),
          ...(err.code ? { code: err.code } : {}),
        });
      }
    }
    return true;
  }

  if (req.method === "POST" && (pathname === "/app/api/plugins/llm/chat" || pathname === "/app/api/plugins/llm/stream")) {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    const controller = new AbortController();
    res.once?.("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const isStream = pathname === "/app/api/plugins/llm/stream";
    try {
      const body = await readJsonBody(req, 2 * 1024 * 1024);
      if (!isStream) {
        const result = await pluginLlm.chat(body, { signal: controller.signal });
        if (!res.destroyed) sendJson(res, 200, { ok: true, ...result });
        return true;
      }
      const stream = await pluginLlm.openStream(body, { signal: controller.signal });
      if (res.destroyed || controller.signal.aborted) return true;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();
      try {
        for await (const ev of stream.events()) {
          if (res.destroyed || controller.signal.aborted) break;
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        }
      } catch (streamErr) {
        if (!res.destroyed && !controller.signal.aborted) {
          res.write(
            `data: ${JSON.stringify({
              type: "error",
              status: streamErr.status || 502,
              error: streamErr.status ? streamErr.message : "ошибка потока llm",
              ...(streamErr.rateLimit ? { rateLimit: streamErr.rateLimit } : {}),
            })}\n\n`
          );
        }
      }
      if (!res.destroyed && !res.writableEnded) res.end();
    } catch (err) {
      if (!res.destroyed && !res.headersSent) {
        sendJson(res, err.status || 502, {
          error: err.status ? err.message : "ошибка запроса llm",
          ...(err.rateLimit ? { rateLimit: err.rateLimit } : {}),
          ...(err.retryAfterSec !== undefined ? { retryAfterSec: err.retryAfterSec } : {}),
          ...(err.code ? { code: err.code } : {}),
        });
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    }
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/plugins/draft/remove") {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    const body = await readJsonBody(req, 64 * 1024);
    if (body?.owner !== owner) {
      sendJson(res, 403, { error: "сменился аккаунт" });
      return true;
    }
    const id = String(body.id || "").trim().toLowerCase();
    pluginsRegistry.removeDraft?.(owner, id);
    eventBus.broadcast?.(owner, "plugins", { action: "drafts_changed", id });
    sendJson(res, 200, { ok: true, deletedId: id });
    return true;
  }

  if (req.method === "POST" && ["/app/api/plugins/publish", "/app/api/plugins/unpublish"].includes(pathname)) {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    const body = await readJsonBody(req, 8 * 1024 * 1024);
    if (body?.owner !== owner) {
      sendJson(res, 403, { error: "сменился аккаунт" });
      return true;
    }
    const id = String(body.id || "").trim().toLowerCase();
    let result;
    if (pathname === "/app/api/plugins/publish") {
      const authorName = await resolveOwnerUsername(owner);
      result = pluginsRegistry.publish({
        id,
        name: body.name,
        description: body.description,
        icon: body.icon,
        code: body.code,
        agentsMd: body.agentsMd,
        owner,
        authorName,
        isAdmin: Boolean(adminService?.isAdmin?.(owner)),
        createOnly: !body.update,
        expectedVersion: body.update ? body.expectedVersion ?? null : null,
        expectedSha256: body.sha256,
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

  if (req.method === "POST" && ["/app/api/plugins/tags", "/app/api/plugins/rollout"].includes(pathname)) {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    const body = await readJsonBody(req, 64 * 1024);
    if (body?.owner !== owner) {
      sendJson(res, 403, { error: "сменился аккаунт" });
      return true;
    }
    const id = String(body.id || "").trim().toLowerCase();
    const isAdmin = Boolean(adminService?.isAdmin?.(owner));
    try {
      const result = pathname === "/app/api/plugins/tags"
        ? pluginsRegistry.setTags(id, { tags: body.tags, isAdmin })
        : pluginsRegistry.triggerRollout(id, { isAdmin });
      eventBus?.broadcastAll?.("plugins", { action: "catalog_changed" });
      sendJson(res, 200, { ok: true, ...result });
    } catch (err) {
      sendJson(res, err.status || 400, { error: err?.message || "не удалось обновить плагин" });
    }
    return true;
  }

  // GET /app/api/plugins — shared catalog + current owner's unpublished local drafts
  if (req.method === "GET" && pathname === "/app/api/plugins") {
    const isAdmin = adminService.isAdmin(owner);
    const plugins = pluginsRegistry.list().map(plugin => ({
      ...plugin,
      canUnpublish: plugin.authorOwner === owner || isAdmin,
      canManageTags: isAdmin,
      version: plugin.updatedAt + ":" + plugin.sha256,
    }));
    const drafts = (pluginsRegistry.listDrafts ? pluginsRegistry.listDrafts(owner) : []).map(draft => ({
      ...draft,
      localDraft: true,
    }));
    sendJson(res, 200, { ok: true, isAdmin, plugins, drafts });
    return true;
  }

  // GET /app/api/plugins/bundle?id=...[&source=draft] — download JS module for installation on client device
  if (req.method === "GET" && pathname === "/app/api/plugins/bundle") {
    const id = String(urlObj.searchParams.get("id") || "").trim().toLowerCase();
    const source = String(urlObj.searchParams.get("source") || "").trim().toLowerCase();
    const plugin = source === "draft"
      ? (pluginsRegistry.getDraft ? pluginsRegistry.getDraft(owner, id) : null)
      : pluginsRegistry.get(id);
    if (!plugin) {
      sendJson(res, 404, { ok: false, error: "плагин не найден" });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      plugin: source === "draft" ? { ...plugin, localDraft: true } : plugin,
    });
    return true;
  }

  return false;
}
