import { hub } from "../hub.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { MAX_CLIENT_BUILD_BYTES, parseClientChangelog } from "../clients-registry.mjs";
import { DESKTOP_LATEST_VERSION } from "../public/modules/desktop-release.js";
import {
  CLIENT_PROTOCOL_VERSION,
  CLIENT_SDK_VERSION,
  OFFICIAL_CLIENT_VERSION,
  WEB_VERSION,
} from "../public/sdk/version.js";
import { readJsonBody, sendJson } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHANGELOG_PATH = path.resolve(__dirname, "..", "CLIENT_CHANGELOG.md");
const VERSION_PATH = path.resolve(__dirname, "..", "public", "sdk", "version.js");
const DESKTOP_RELEASE_PATH = path.resolve(__dirname, "..", "public", "modules", "desktop-release.js");

export async function readLiveClientVersions() {
  try {
    const [src, deskSrc] = await Promise.all([
      fs.readFile(hub.webRoot() ? path.join(hub.webRoot(), "sdk/version.js") : VERSION_PATH, "utf8"),
      fs.readFile(DESKTOP_RELEASE_PATH, "utf8").catch(() => ""),
    ]);
    const webMatch = /WEB_VERSION\s*=\s*(\d+)/.exec(src);
    const offMatch = /OFFICIAL_CLIENT_VERSION\s*=\s*["']([^"']+)["']/.exec(src);
    const webVer = webMatch
      ? Number(webMatch[1])
      : (offMatch && /^\d+$/.test(offMatch[1]) ? Number(offMatch[1]) : WEB_VERSION);
    const off = offMatch?.[1] || String(webVer);
    const cli = /DESKTOP_LATEST_VERSION\s*=\s*["']([^"']+)["']/.exec(deskSrc)?.[1] || DESKTOP_LATEST_VERSION;
    const sdk = /CLIENT_SDK_VERSION\s*=\s*["']([^"']+)["']/.exec(src)?.[1] || CLIENT_SDK_VERSION;
    const proto = Number(/CLIENT_PROTOCOL_VERSION\s*=\s*(\d+)/.exec(src)?.[1] || CLIENT_PROTOCOL_VERSION);
    return {
      clientVersion: hub.desktop() || cli,
      webVersion: webVer,
      officialVersion: off,
      sdkVersion: sdk,
      protocolVersion: proto,
    };
  } catch {
    return {
      clientVersion: DESKTOP_LATEST_VERSION,
      webVersion: WEB_VERSION,
      officialVersion: OFFICIAL_CLIENT_VERSION,
      sdkVersion: CLIENT_SDK_VERSION,
      protocolVersion: CLIENT_PROTOCOL_VERSION,
    };
  }
}

function escapeInlineJson(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function injectClientHost(html, meta, assetVersion = "") {
  const ver = assetVersion ? `?v=${encodeURIComponent(assetVersion)}` : "";
  const snippet =
    `<script>window.__AMADEUS_CLIENT_META__=${escapeInlineJson(meta)};</script>` +
    `<script src="/app/sdk/client-host.js${ver}"></script>`;
  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${snippet}`);
  }
  if (/<body\b[^>]*>/i.test(html)) {
    return html.replace(/<body\b[^>]*>/i, (m) => `${snippet}\n${m}`);
  }
  return `${snippet}\n${html}`;
}

export async function readClientChangelogText() {
  try {
    return await fs.readFile(CHANGELOG_PATH, "utf8");
  } catch {
    return "";
  }
}

export async function handleClientRoutes({
  req,
  res,
  pathname,
  urlObj,
  owner,
  clientsRegistry,
  adminService,
  authAccounts = null,
  emailSettings = null,
  botToken = "",
  resolveOwnerUsername,
  eventBus,
  assetVersion = "",
}) {
  // 1. Static / hosted client assets under /app/clients/*
  if (req.method === "GET" && pathname.startsWith("/app/clients/")) {
    if (!clientsRegistry) {
      sendJson(res, 503, { error: "реестр клиентов недоступен" });
      return true;
    }

    // Draft route: /app/clients/draft/<id> or /app/clients/draft/<id>/<relPath>
    const draftMatch = /^\/app\/clients\/draft\/([a-z0-9][a-z0-9_-]{1,39})(?:\/(.*))?$/.exec(pathname);
    if (draftMatch) {
      const [, id, rest] = draftMatch;
      if (rest === undefined) {
        res.writeHead(302, { Location: `/app/clients/draft/${encodeURIComponent(id)}/` });
        res.end();
        return true;
      }
      const relPath = rest || "index.html";
      const file = clientsRegistry.readDraftFile(owner, id, relPath);
      if (!file) {
        sendJson(res, 404, { error: "файл черновика клиента не найден" });
        return true;
      }
      const isIndexHtml = file.relPath === "index.html";
      const isHtml =
        isIndexHtml ||
        /^text\/html\b/i.test(String(file.contentType || "")) ||
        /\.html?$/i.test(String(file.relPath || ""));
      const ver = isIndexHtml ? await readLiveClientVersions() : null;
      const body = isIndexHtml
        ? injectClientHost(
            file.content,
            {
              ...file.meta,
              source: "draft",
              clientVersion: ver.clientVersion,
              webVersion: ver.webVersion,
              officialVersion: ver.officialVersion,
              sdkVersion: ver.sdkVersion,
            },
            assetVersion
          )
        : file.content;
      res.writeHead(200, {
        "Content-Type": file.contentType,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        ...(isHtml
          ? {
              "X-Frame-Options": "DENY",
              "Content-Security-Policy": "frame-ancestors 'none'",
            }
          : {}),
      });
      res.end(body);
      return true;
    }

    // Published catalog route: /app/clients/<id> or /app/clients/<id>/<relPath>
    const pubMatch = /^\/app\/clients\/([a-z0-9][a-z0-9_-]{1,39})(?:\/(.*))?$/.exec(pathname);
    if (pubMatch) {
      const [, id, rest] = pubMatch;
      if (rest === undefined) {
        res.writeHead(302, { Location: `/app/clients/${encodeURIComponent(id)}/` });
        res.end();
        return true;
      }
      const relPath = rest || "index.html";
      const file = clientsRegistry.readPublishedFile(id, relPath);
      if (!file) {
        sendJson(res, 404, { error: "файл клиента не найден" });
        return true;
      }
      const isIndexHtml = file.relPath === "index.html";
      const isHtml =
        isIndexHtml ||
        /^text\/html\b/i.test(String(file.contentType || "")) ||
        /\.html?$/i.test(String(file.relPath || ""));
      const ver = isIndexHtml ? await readLiveClientVersions() : null;
      const body = isIndexHtml
        ? injectClientHost(
            file.content,
            {
              ...file.meta,
              source: "catalog",
              clientVersion: ver.clientVersion,
              webVersion: ver.webVersion,
              officialVersion: ver.officialVersion,
              sdkVersion: ver.sdkVersion,
            },
            assetVersion
          )
        : file.content;
      res.writeHead(200, {
        "Content-Type": file.contentType,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        ...(isHtml
          ? {
              "X-Frame-Options": "DENY",
              "Content-Security-Policy": "frame-ancestors 'none'",
            }
          : {}),
      });
      res.end(body);
      return true;
    }

    sendJson(res, 404, { error: "клиент не найден" });
    return true;
  }

  if (!pathname.startsWith("/app/api/clients")) return false;
  if (!clientsRegistry) {
    sendJson(res, 503, { error: "реестр клиентов недоступен" });
    return true;
  }

  // GET /app/api/clients/capabilities
  if (req.method === "GET" && pathname === "/app/api/clients/capabilities") {
    const ver = await readLiveClientVersions();
    const authMethods = [
      "totp",
      ...(String(botToken || "").trim() ? ["telegram"] : []),
      ...(emailSettings?.isConfigured?.() ? ["email"] : []),
    ];
    sendJson(res, 200, {
      ok: true,
      coreId: authAccounts?.coreId || "",
      clientVersion: ver.clientVersion,
      webVersion: ver.webVersion,
      officialVersion: ver.officialVersion,
      sdkVersion: ver.sdkVersion,
      protocolVersion: ver.protocolVersion,
      authMethods,
      features: ["nodes", "branches", "pc", "plugins", "clients", "snapshots", "storage", "subagents", "voice", "multi-auth", "invites"],
    });
    return true;
  }

  // GET /app/api/clients/changelog?since=425
  if (req.method === "GET" && pathname === "/app/api/clients/changelog") {
    const since = String(urlObj?.searchParams?.get("since") || "").trim();
    const [raw, ver] = await Promise.all([readClientChangelogText(), readLiveClientVersions()]);
    const parsed = parseClientChangelog(raw, since);
    sendJson(res, 200, {
      ok: true,
      clientVersion: ver.clientVersion,
      webVersion: ver.webVersion,
      officialVersion: ver.officialVersion,
      sdkVersion: ver.sdkVersion,
      since: since || null,
      entries: parsed.entries,
      markdown: parsed.markdown,
    });
    return true;
  }

  // GET /app/api/clients — showcase catalog + caller's own drafts + official info
  if (req.method === "GET" && pathname === "/app/api/clients") {
    const ver = await readLiveClientVersions();
    const isAdmin = Boolean(adminService?.isAdmin?.(owner));
    const catalog = clientsRegistry.list().map((item) => ({
      ...item,
      source: "catalog",
      canUnpublish: item.authorOwner === owner || isAdmin,
      versionKey: `${item.updatedAt}:${item.sha256}`,
      url: `/app/clients/${encodeURIComponent(item.id)}/`,
    }));
    const drafts = clientsRegistry.listDrafts(owner).map((item) => ({
      ...item,
      source: "draft",
      canPublish: true,
      versionKey: `${item.updatedAt}:${item.sha256}`,
      url: `/app/clients/draft/${encodeURIComponent(item.id)}/`,
    }));
    sendJson(res, 200, {
      ok: true,
      official: {
        id: "default",
        name: "Amadeus",
        clientVersion: ver.clientVersion,
        webVersion: ver.webVersion,
        version: ver.officialVersion,
        sdkVersion: ver.sdkVersion,
        protocolVersion: ver.protocolVersion,
        url: "/app/?client=default",
      },
      catalog,
      drafts,
    });
    return true;
  }

  // GET /app/api/clients/bundle?id=...&source=catalog|draft
  if (req.method === "GET" && pathname === "/app/api/clients/bundle") {
    const id = String(urlObj?.searchParams?.get("id") || "").trim().toLowerCase();
    const source = String(urlObj?.searchParams?.get("source") || "catalog").trim().toLowerCase();
    const client = source === "draft"
      ? clientsRegistry.getDraft(owner, id)
      : clientsRegistry.get(id);
    if (!client) {
      sendJson(res, 404, { ok: false, error: "клиент не найден" });
      return true;
    }
    sendJson(res, 200, { ok: true, source: source === "draft" ? "draft" : "catalog", client });
    return true;
  }

  // GET / HEAD /app/api/clients/build?id=...&target=...&source=catalog|draft
  if ((req.method === "GET" || req.method === "HEAD") && pathname === "/app/api/clients/build") {
    const id = String(urlObj?.searchParams?.get("id") || "").trim().toLowerCase();
    const target = String(urlObj?.searchParams?.get("target") || "").trim().toLowerCase();
    const source = String(urlObj?.searchParams?.get("source") || "catalog").trim().toLowerCase();
    const found = clientsRegistry.readBuild({ id, target, owner, source });
    if (!found) {
      sendJson(res, 404, { ok: false, error: "сборка не найдена" });
      return true;
    }
    res.writeHead(200, {
      "Content-Type": found.mime || "application/octet-stream",
      "Content-Length": found.size,
      "Content-Disposition": `attachment; filename="${found.filename}"`,
      "X-Amadeus-SHA256": found.sha256,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    res.end(req.method === "HEAD" ? undefined : found.bytes);
    return true;
  }

  // POST /app/api/clients/build/upload?id=...&target=...&scope=draft|catalog
  if (req.method === "POST" && pathname === "/app/api/clients/build/upload") {
    try {
      const id = String(urlObj?.searchParams?.get("id") || "").trim().toLowerCase();
      const target = String(urlObj?.searchParams?.get("target") || "").trim().toLowerCase();
      const scope = String(urlObj?.searchParams?.get("scope") || "draft").trim().toLowerCase();
      const bytes = await new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const failRead = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        req.on("data", (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > MAX_CLIENT_BUILD_BYTES) {
            failRead(Object.assign(new Error("размер сборки превышает 128 МиБ"), { status: 413 }));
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
        req.on("error", failRead);
      });
      const saved = clientsRegistry.saveBuild({
        id,
        target,
        bytes,
        owner,
        scope,
        isAdmin: Boolean(adminService?.isAdmin?.(owner)),
      });
      if (saved.scope === "catalog") {
        eventBus?.broadcastAll?.("clients", { action: "catalog_changed", id: saved.id });
      } else {
        eventBus?.broadcast?.(owner, "clients", { action: "draft_changed", id: saved.id });
      }
      sendJson(res, 200, { ok: true, build: saved });
    } catch (err) {
      sendJson(res, err.status || 400, { error: err?.message || "не удалось загрузить сборку" });
    }
    return true;
  }

  // POST /app/api/clients/publish
  if (req.method === "POST" && pathname === "/app/api/clients/publish") {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    const body = await readJsonBody(req, 4 * 1024 * 1024);
    if (body?.owner && body.owner !== owner) {
      sendJson(res, 403, { error: "сменился аккаунт" });
      return true;
    }
    const authorName = await resolveOwnerUsername(owner);
    const result = clientsRegistry.publish({
      id: body.id,
      kind: body.kind,
      name: body.name,
      version: body.version,
      targetCoreVersion: body.targetCoreVersion,
      description: body.description,
      changelog: body.changelog,
      icon: body.icon,
      files: body.files,
      fromDraft: body.fromDraft !== false && !body.files,
      owner,
      authorName,
      isAdmin: Boolean(adminService?.isAdmin?.(owner)),
      createOnly: Boolean(body.createOnly),
      expectedSha256: body.expectedSha256 || null,
    });
    eventBus?.broadcastAll?.("clients", {
      action: "catalog_changed",
      id: result.client.id,
      version: result.client.version,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  // POST /app/api/clients/unpublish
  if (req.method === "POST" && pathname === "/app/api/clients/unpublish") {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    const body = await readJsonBody(req, 64 * 1024);
    if (body?.owner && body.owner !== owner) {
      sendJson(res, 403, { error: "сменился аккаунт" });
      return true;
    }
    const result = clientsRegistry.remove(body.id, {
      owner,
      isAdmin: Boolean(adminService?.isAdmin?.(owner)),
      expectedVersion: body.version ?? null,
    });
    eventBus?.broadcastAll?.("clients", { action: "catalog_changed", id: result.id });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  // POST /app/api/clients/draft/delete
  if (req.method === "POST" && pathname === "/app/api/clients/draft/delete") {
    if (!/^application\/json\b/i.test(req.headers["content-type"] || "")) {
      sendJson(res, 415, { error: "ожидается JSON" });
      return true;
    }
    const body = await readJsonBody(req, 64 * 1024);
    const result = clientsRegistry.removeDraft(owner, body.id);
    eventBus?.broadcast?.(owner, "clients", { action: "draft_changed", id: body.id });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  return false;
}
