import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { guessMediaKind, guessMime } from "../media-store.mjs";
import { normalizeWsRelPath, resolveSandboxHostPath, workspaceItems } from "../sandbox.mjs";
import { sanitizeFilename } from "../storage-artifacts.mjs";
import { createWorkspaceWriter, listWorkspaceDirectory } from "../workspace-files.mjs";
import { readJsonBody, readRawBody, sendJson } from "./helpers.mjs";

import { hub } from "../hub.mjs";
const INSTALLER_FILES = {
  ios: { file: "Amadeus-iOS.ipa", downloadName: "Amadeus-iOS.ipa" },
  windows: { file: "KurisuConnect.exe", downloadName: "Amadeus-Windows.exe" },
  "darwin-arm64": { file: "Amadeus-macOS-arm64.dmg", downloadName: "Amadeus-macOS-arm64.dmg" },
  "darwin-x64": { file: "Amadeus-macOS-x86_64.dmg", downloadName: "Amadeus-macOS-x86_64.dmg" },
  android: { file: "Amadeus-Android.apk", downloadName: "Amadeus-Android.apk" },
};

const WS_ID_RE = /^ws[1-9]\d{0,5}$/;
const ACTIVE_WEB_EXT_RE = /\.(?:html?|xhtml|svgz?|xml|xsl|xslt|mht|mhtml)$/i;
const ACTIVE_WEB_MIME_RE = /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|(?:application|text)\/xml)\b/i;
const FILE_SANDBOX_CSP = "default-src 'none'; sandbox";

function isActiveWebDocument(fileName, mime) {
  return ACTIVE_WEB_EXT_RE.test(String(fileName || "")) || ACTIVE_WEB_MIME_RE.test(String(mime || ""));
}
const WS_UPLOAD_CHUNK_BYTES = 2 * 1024 * 1024;
const WS_WRITE_SLICE_BYTES = 512 * 1024;
const WS_STALE_UPLOAD_MS = 2 * 60 * 60 * 1000;
const wsActiveUploads = new Map();

async function abortWsUpload(up) {
  clearTimeout(up.timer);
  wsActiveUploads.delete(up.id);
  await up.writer.abort().catch(() => {});
}

function waitForWsChunk(up) {
  up.busy = false;
  up.timer = setTimeout(() => void abortWsUpload(up), WS_STALE_UPLOAD_MS).unref();
}

function claimWsUpload(uploadId, owner, res) {
  const up = wsActiveUploads.get(uploadId);
  if (!up || up.owner !== String(owner)) {
    sendJson(res, 404, { error: "сессия загрузки не найдена" });
    return null;
  }
  if (up.busy) {
    sendJson(res, 409, { error: "предыдущая часть файла ещё загружается" });
    return null;
  }
  up.busy = true;
  clearTimeout(up.timer);
  return up;
}

function wsFailure(res, err) {
  if (res.destroyed) return;
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599
    ? err.status : 502;
  sendJson(res, status, { error: err?.message || "ошибка файловой операции в среде" });
}

async function readUploadChunk(req, encoding, strict) {
  const maxBody = encoding === "base64" ? 12 * 1024 * 1024 : 10 * 1024 * 1024;
  const raw = await readRawBody(req, maxBody);
  if (encoding !== "base64") return raw;

  const ct = String(req.headers["content-type"] || "").toLowerCase();
  let b64;
  if (ct.includes("application/json")) {
    try {
      const parsed = raw.length ? JSON.parse(raw.toString("utf8")) : {};
      b64 = parsed?.dataBase64;
    } catch {
      throw Object.assign(new Error("некорректный json-чанк"), { status: 400 });
    }
  } else {
    b64 = raw.toString("utf8");
  }
  if (strict && typeof b64 !== "string") {
    throw Object.assign(new Error("отсутствуют данные файла"), { status: 400 });
  }
  b64 = String(b64 || "").replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
    throw Object.assign(new Error("некорректный base64-чанк"), { status: 400 });
  }
  const buf = Buffer.from(b64, "base64");
  if (strict) {
    const canonical = buf.toString("base64");
    if (b64 !== canonical && b64 !== canonical.replace(/=+$/, "")) {
      throw Object.assign(new Error("некорректный base64-чанк"), { status: 400 });
    }
  }
  return buf;
}

async function readWsFileChunk(workspaces, owner, wsId, project, relPath, stat, offset, length) {
  const chunk = await workspaces.callFs(owner, wsId, {
    project, op: "readChunk", path: relPath, offset, length, readOnly: true, agentMode: false,
  });
  if (chunk?.ok !== true || chunk.size !== stat.size || typeof chunk.data !== "string" ||
      (stat.mtimeMs != null && chunk.mtimeMs !== stat.mtimeMs)) {
    throw new Error("файл изменился или недоступен");
  }
  const buf = Buffer.from(chunk.data, "base64");
  const end = offset + buf.length;
  if (!buf.length || buf.length > length || end > stat.size ||
      chunk.eof !== (end === stat.size) || buf.toString("base64") !== chunk.data) {
    throw new Error("получены неполные или некорректные данные файла");
  }
  return buf;
}

function waitForDrain(res) {
  return new Promise((resolve) => {
    function done() {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    }
    res.once("drain", done);
    res.once("close", done);
  });
}

function extractWsIdParam(urlObj, body = null) {
  const direct = String(
    body?.wsId || urlObj?.searchParams?.get("wsId") || ""
  ).trim();
  if (direct) return direct;
  const rootRaw = String(body?.root || urlObj?.searchParams?.get("root") || "").trim();
  if (rootRaw.startsWith("ws:")) return rootRaw.slice(3).trim();
  return "";
}

export async function handleStorageAndMediaRoutes({
  req,
  res,
  pathname,
  urlObj,
  owner,
  agentId,
  adminService = null,
  vmOpts,
  db,
  storageArtifacts,
  mediaStore,
  pcProxy = null,
  workspaces = null,
  distRoot = "/opt/kurisu-connect/dist",
}) {
  // GET /app/api/desktop-installer?platform=windows|darwin-arm64|darwin-x64
  if (req.method === "GET" && pathname === "/app/api/desktop-installer") {
    const plat = String(urlObj.searchParams.get("platform") || "windows").toLowerCase();
    const spec = INSTALLER_FILES[plat];
    if (!spec) {
      sendJson(res, 400, { error: "Unknown installer platform" });
      return true;
    }
    if (urlObj.searchParams.get("meta") === "1") {
      const hubPath = await hub.artifact(spec.file);
      const meta = hubPath ? hub.desktopInstallerMeta?.(spec.file) : null;
      if (meta) {
        sendJson(res, 200, { ok: true, ...meta });
        return true;
      }
      try {
        const distStat = await fsp.stat(path.join(distRoot, spec.file));
        if (distStat.isFile()) {
          sendJson(res, 200, { ok: true, mode: "dist", artifactName: spec.file });
          return true;
        }
      } catch {}
      sendJson(res, 404, { error: "Установщик не найден на сервере" });
      return true;
    }
    const absPath = await hub.artifact(spec.file) || path.join(distRoot, spec.file);
    let stat;
    try {
      stat = await fsp.stat(absPath);
      if (!stat.isFile()) throw new Error("not a file");
    } catch {
      sendJson(res, 404, { error: "Установщик не найден на сервере" });
      return true;
    }
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(stat.size),
      "Content-Disposition": `attachment; filename="${spec.downloadName}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    const stream = fs.createReadStream(absPath);
    stream.on("error", () => { try { res.destroy(); } catch {} });
    stream.pipe(res);
    return true;
  }

  // GET /app/api/ws/dirs?wsId=ws1&path=.
  if (req.method === "GET" && pathname === "/app/api/ws/dirs") {
    if (!workspaces) {
      sendJson(res, 503, { error: "Среды недоступны" });
      return true;
    }
    const wsId = String(urlObj.searchParams.get("wsId") || "").trim();
    if (!WS_ID_RE.test(wsId)) {
      sendJson(res, 400, { error: "Некорректный идентификатор среды" });
      return true;
    }
    const relPath = normalizeWsRelPath(urlObj.searchParams.get("path") ?? ".");
    if (relPath === null) {
      sendJson(res, 400, { error: "Некорректный путь" });
      return true;
    }
    const data = await workspaces.callProjects(owner, wsId, { action: "list", relPath });
    sendJson(res, 200, data);
    return true;
  }

  // POST /app/api/ws/mkdir
  if (req.method === "POST" && pathname === "/app/api/ws/mkdir") {
    if (!workspaces) {
      sendJson(res, 503, { error: "Среды недоступны" });
      return true;
    }
    const body = await readJsonBody(req);
    const wsId = String(body?.wsId || "").trim();
    if (!WS_ID_RE.test(wsId)) {
      sendJson(res, 400, { error: "Некорректный идентификатор среды" });
      return true;
    }
    const parentRel = normalizeWsRelPath(body?.parentRel ?? ".");
    if (parentRel === null) {
      sendJson(res, 400, { error: "Некорректный родительский путь" });
      return true;
    }
    const data = await workspaces.callProjects(owner, wsId, {
      action: "mkdir",
      relPath: parentRel,
      name: body?.name,
    });
    if (data?.ok === false) {
      sendJson(res, 400, data);
      return true;
    }
    sendJson(res, 200, data?.created ? { ok: true, ...data } : { ok: true, created: data });
    return true;
  }

  // GET /app/api/artifacts
  if (req.method === "GET" && pathname === "/app/api/artifacts") {
    const data = await storageArtifacts.listArtifacts(owner, agentId);
    sendJson(res, 200, data);
    return true;
  }

  // GET /app/api/artifact-text?path=...&sessionKey=...&deviceId=...&wsId=...
  if (req.method === "GET" && pathname === "/app/api/artifact-text") {
    const rawPath = urlObj.searchParams.get("path") || "";
    const sessionKey = urlObj.searchParams.get("sessionKey") || "";
    const deviceId = urlObj.searchParams.get("deviceId") || "";
    const wsIdParam = extractWsIdParam(urlObj);

    const previewWsFile = async (wsId, project, relCandidate) => {
      const cleanRel = normalizeWsRelPath(relCandidate);
      if (!cleanRel || cleanRel === ".") return null;
      const st = await workspaces.callFs(owner, wsId, {
        project,
        op: "stat",
        path: cleanRel,
        readOnly: true,
        agentMode: false,
      });
      if (st?.ok !== true || st.exists !== true || st.type !== "file") return null;
      if (!Number.isSafeInteger(st.size) || st.size < 0) return null;
      if (st.size > 512 * 1024) {
        return { tooLarge: true };
      }
      const buf = st.size === 0 ? Buffer.alloc(0)
        : await readWsFileChunk(workspaces, owner, wsId, project, cleanRel, st, 0, st.size);
      if (buf.length !== st.size) throw new Error("файл прочитан не полностью");
      if (buf.subarray(0, 1024).includes(0)) {
        return { binary: true };
      }
      const fullRel = project && project !== "." ? `${project}/${cleanRel}` : cleanRel;
      const name = path.posix.basename(fullRel);
      const q = `wsId=${encodeURIComponent(wsId)}&path=${encodeURIComponent(fullRel)}`;
      const wsInfo = workspaces.inspect(owner, wsId);
      return {
        ok: true,
        source: "ws",
        wsId,
        deviceLabel: wsInfo?.label || wsId,
        name,
        size: buf.length,
        relPath: fullRel,
        url: `/app/api/storage/download?${q}&inline=1`,
        downloadUrl: `/app/api/storage/download?${q}`,
        content: buf.toString("utf8"),
      };
    };

    if (wsIdParam) {
      if (!workspaces) {
        sendJson(res, 503, { error: "Среды недоступны" });
        return true;
      }
      if (!WS_ID_RE.test(wsIdParam)) {
        sendJson(res, 400, { error: "Некорректный идентификатор среды" });
        return true;
      }
      let resPreview;
      try {
        resPreview = await previewWsFile(wsIdParam, ".", rawPath);
      } catch (err) {
        wsFailure(res, err);
        return true;
      }
      if (!resPreview) {
        sendJson(res, 404, { error: "Файл не найден или недоступен" });
        return true;
      }
      if (resPreview.tooLarge) {
        sendJson(res, 413, { error: "Файл слишком большой для предпросмотра (> 512 КБ)" });
        return true;
      }
      if (resPreview.binary) {
        sendJson(res, 415, { error: "Бинарный файл — предпросмотр текста недоступен" });
        return true;
      }
      sendJson(res, 200, resPreview);
      return true;
    }

    const effectiveSessionKey = sessionKey || urlObj.searchParams.get("key") || "";
    const cloudSessionWs = effectiveSessionKey
      ? db?.getSession?.(effectiveSessionKey, owner)?.workspace || null
      : null;
    const isAdmin = Boolean(adminService?.isAdmin?.(owner) ?? agentId === "admin");
    const cloudPath = !deviceId
      ? resolveSandboxHostPath({
          owner,
          rawPath,
          sessionWorkspace: cloudSessionWs,
          userBase: vmOpts?.userBase,
          isAdmin,
        })
      : "";
    const reg = !deviceId && cloudPath && mediaStore.registerFile(owner, agentId, cloudPath);
    if (reg) {
      const entry = mediaStore.getForOwner(reg.token, owner);
      if (!entry) {
        sendJson(res, 404, { error: "Файл недоступен" });
        return true;
      }
      if (entry.size > 512 * 1024) {
        sendJson(res, 413, { error: "Файл слишком большой для предпросмотра (> 512 КБ)" });
        return true;
      }
      const buf = await fsp.readFile(entry.realPath);
      if (buf.subarray(0, 1024).includes(0)) {
        sendJson(res, 415, { error: "Бинарный файл — предпросмотр текста недоступен" });
        return true;
      }
      const content = buf.toString("utf8");
      sendJson(res, 200, {
        ok: true,
        source: "cloud",
        name: entry.name,
        size: entry.size,
        url: reg.url,
        downloadUrl: reg.downloadUrl,
        content,
      });
      return true;
    }
    if (pcProxy?.resolveOwnerPcFile) {
      const sessWs = sessionKey ? db?.getSession?.(sessionKey, owner)?.workspace || null : null;
      const pcFile = await pcProxy.resolveOwnerPcFile(owner, rawPath, {
        sessionWorkspace: sessWs,
        deviceId,
        shareId: urlObj.searchParams.get("shareId") || "",
      });
      if (pcFile) {
        if (pcFile.size > 512 * 1024) {
          sendJson(res, 413, { error: "Файл слишком большой для предпросмотра (> 512 КБ)" });
          return true;
        }
        const buf = await fsp.readFile(pcFile.absPath);
        if (buf.subarray(0, 1024).includes(0)) {
          sendJson(res, 415, { error: "Бинарный файл — предпросмотр текста недоступен" });
          return true;
        }
        const q = `deviceId=${encodeURIComponent(pcFile.deviceId)}&shareId=${encodeURIComponent(pcFile.shareId || "")}&path=${encodeURIComponent(pcFile.relPath)}`;
        sendJson(res, 200, {
          ok: true,
          source: "pc",
          name: pcFile.name,
          size: pcFile.size,
          relPath: pcFile.relPath,
          deviceId: pcFile.deviceId,
          shareId: pcFile.shareId,
          deviceLabel: pcFile.deviceLabel,
          folderName: pcFile.folderName,
          localPath: pcFile.localPath,
          url: `/app/api/pc-file?${q}`,
          downloadUrl: `/app/api/pc-file?${q}&download=1`,
          content: buf.toString("utf8"),
        });
        return true;
      }
    }
    if (!deviceId && workspaces && cloudSessionWs) {
      const attachedWs = workspaceItems(cloudSessionWs).filter((i) => i.mode === "ws");
      const cleanedCand = String(rawPath || "")
        .replace(/^file:\/\//i, "")
        .replace(/^\/workspace\//, "")
        .trim();
      for (const item of attachedWs) {
        if (!workspaces.inspect(owner, item.wsId)?.online) continue;
        const hit = await previewWsFile(item.wsId, item.relPath || ".", cleanedCand).catch(() => null);
        if (!hit) continue;
        if (hit.tooLarge) {
          sendJson(res, 413, { error: "Файл слишком большой для предпросмотра (> 512 КБ)" });
          return true;
        }
        if (hit.binary) {
          sendJson(res, 415, { error: "Бинарный файл — предпросмотр текста недоступен" });
          return true;
        }
        sendJson(res, 200, hit);
        return true;
      }
    }
    sendJson(res, 404, { error: "Файл не найден или недоступен" });
    return true;
  }

  // GET /app/api/storage/download?wsId=ws1&path=...
  if (req.method === "GET" && pathname === "/app/api/storage/download") {
    const wsId = extractWsIdParam(urlObj);
    const rawPath = urlObj.searchParams.get("path") || "";
    if (!wsId) {
      sendJson(res, 400, { error: "Укажи wsId для скачивания из среды" });
      return true;
    }
    if (!workspaces) {
      sendJson(res, 503, { error: "Среды недоступны" });
      return true;
    }
    if (!WS_ID_RE.test(wsId)) {
      sendJson(res, 400, { error: "Некорректный идентификатор среды" });
      return true;
    }
    const cleanRel = normalizeWsRelPath(rawPath);
    if (!cleanRel || cleanRel === ".") {
      sendJson(res, 400, { error: "Некорректный путь к файлу" });
      return true;
    }
    const st = await workspaces.callFs(owner, wsId, {
      project: ".",
      op: "stat",
      path: cleanRel,
      readOnly: true,
      agentMode: false,
    });
    if (st?.ok !== true || st.exists !== true || st.type !== "file") {
      sendJson(res, 404, { error: "файл не найден или недоступен" });
      return true;
    }
    if (!Number.isSafeInteger(st.size) || st.size < 0) {
      sendJson(res, 502, { error: "среда вернула некорректный размер файла" });
      return true;
    }
    const fileName = path.posix.basename(cleanRel);
    const mime = guessMime(fileName);
    const kind = guessMediaKind(fileName, mime);
    const inlineAllowed =
      urlObj.searchParams.get("inline") === "1" &&
      !isActiveWebDocument(fileName, mime) &&
      (kind === "image" ||
        kind === "video" ||
        kind === "audio" ||
        /^text\/|^application\/(?:json|javascript|x-yaml|toml)/i.test(mime));
    const safeAscii = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const encodedName = encodeURIComponent(fileName);
    const disposition = `${inlineAllowed ? "inline" : "attachment"}; filename="${safeAscii}"; filename*=UTF-8''${encodedName}`;
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": String(st.size),
      "Content-Disposition": disposition,
      "Content-Security-Policy": FILE_SANDBOX_CSP,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    let offset = 0;
    try {
      while (offset < st.size && !res.destroyed) {
        const length = Math.min(262144, st.size - offset);
        const buf = await readWsFileChunk(workspaces, owner, wsId, ".", cleanRel, st, offset, length);
        if (res.destroyed) return true;
        offset += buf.length;
        if (!res.write(buf)) await waitForDrain(res);
      }
      if (!res.destroyed) res.end();
    } catch {
      // Headers already promise the full length. Never end a short response successfully.
      res.destroy();
    }
    return true;
  }

  // GET /app/api/pc-file?deviceId=...&path=...&download=1 (owner-scoped file streaming from connected PC share)
  if (req.method === "GET" && pathname === "/app/api/pc-file") {
    const rawPath = urlObj.searchParams.get("path") || "";
    const deviceId = urlObj.searchParams.get("deviceId") || "";
    const sessionKey = urlObj.searchParams.get("sessionKey") || "";
    if (!pcProxy?.resolveOwnerPcFile) {
      sendJson(res, 503, { error: "Подключение ПК недоступно" });
      return true;
    }
    const sessWs = sessionKey ? db?.getSession?.(sessionKey, owner)?.workspace || null : null;
    const pcFile = await pcProxy.resolveOwnerPcFile(owner, rawPath, {
      sessionWorkspace: sessWs,
      deviceId,
      shareId: urlObj.searchParams.get("shareId") || "",
    });
    if (!pcFile) {
      sendJson(res, 404, { error: "Файл на ПК не найден или устройство офлайн" });
      return true;
    }
    const inlineAllowed =
      !isActiveWebDocument(pcFile.name, pcFile.mime) &&
      (pcFile.kind === "image" ||
        pcFile.kind === "video" ||
        pcFile.kind === "audio" ||
        /^text\/|^application\/(?:json|javascript|x-yaml|toml)/i.test(pcFile.mime));
    const forceDownload = urlObj.searchParams.get("download") === "1" || !inlineAllowed;
    const safeAscii = pcFile.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const encodedName = encodeURIComponent(pcFile.name);
    const disposition = `${forceDownload ? "attachment" : "inline"}; filename="${safeAscii}"; filename*=UTF-8''${encodedName}`;
    res.writeHead(200, {
      "Content-Type": pcFile.mime,
      "Content-Length": String(pcFile.size),
      "Content-Disposition": disposition,
      "Content-Security-Policy": FILE_SANDBOX_CSP,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    const stream = fs.createReadStream(pcFile.absPath);
    stream.on("error", () => { try { res.destroy(); } catch {} });
    stream.pipe(res);
    return true;
  }

  // POST /app/api/artifacts/delete (cloud artifacts only)
  if (req.method === "POST" && pathname === "/app/api/artifacts/delete") {
    const body = await readJsonBody(req);
    const result = await storageArtifacts.deleteCloudArtifact(owner, body.id);
    sendJson(res, 200, result);
    return true;
  }

  // GET /app/api/storage/list?root=...&wsId=...&path=...
  if (req.method === "GET" && pathname === "/app/api/storage/list") {
    const rootParam = String(urlObj.searchParams.get("root") || "").trim();
    const wsIdParam = extractWsIdParam(urlObj);
    const relPath = urlObj.searchParams.get("path") || ".";
    const params = urlObj.searchParams;
    const pageNumber = (key) => {
      const value = params.get(key);
      if (value === null) return undefined;
      return /^\d+$/.test(value) ? Number(value) : NaN;
    };
    const offset = pageNumber("offset");
    const limit = pageNumber("limit");
    const revision = params.get("revision") ?? undefined;
    if (revision !== undefined && !revision.trim()) {
      sendJson(res, 400, { error: "некорректные параметры страницы каталога" });
      return true;
    }
    if (wsIdParam) {
      if (!workspaces) {
        sendJson(res, 503, { error: "Среды недоступны" });
        return true;
      }
      if (!WS_ID_RE.test(wsIdParam)) {
        sendJson(res, 400, { error: "Некорректный идентификатор среды" });
        return true;
      }
      const cleanRel = normalizeWsRelPath(relPath);
      if (cleanRel === null) {
        sendJson(res, 400, { error: "Некорректный путь" });
        return true;
      }
      const wsInfo = workspaces.lookup(owner, wsIdParam);
      let listed;
      try {
        listed = await listWorkspaceDirectory(
          args => workspaces.callFs(owner, wsIdParam, { project: ".", readOnly: true, agentMode: false, ...args }),
          { path: cleanRel, offset, limit, revision },
        );
      } catch (err) {
        wsFailure(res, err);
        return true;
      }
      const resolvedRel = listed.path || cleanRel;
      const dirs = [];
      const files = [];
      for (const entry of listed.entries) {
        if (!entry?.name) continue;
        const childRel = resolvedRel === "." ? entry.name : `${resolvedRel}/${entry.name}`;
        if (entry.type === "dir") {
          dirs.push({
            type: "dir",
            source: "ws",
            wsId: wsIdParam,
            deviceLabel: wsInfo.label,
            name: entry.name,
            relPath: childRel,
            size: 0,
            fileCount: 0,
            mtime: entry.mtimeMs || 0,
          });
        } else if (entry.type === "file") {
          const mime = guessMime(entry.name);
          const kind = guessMediaKind(entry.name, mime);
          const q = `wsId=${encodeURIComponent(wsIdParam)}&path=${encodeURIComponent(childRel)}`;
          files.push({
            type: "file",
            source: "ws",
            wsId: wsIdParam,
            deviceLabel: wsInfo.label,
            name: entry.name,
            relPath: childRel,
            dirRel: resolvedRel,
            size: entry.size || 0,
            mime,
            kind,
            mtime: entry.mtimeMs || 0,
            url: `/app/api/storage/download?${q}&inline=1`,
            downloadUrl: `/app/api/storage/download?${q}`,
          });
        }
      }
      const parentRel =
        resolvedRel === "."
          ? null
          : path.posix.dirname(resolvedRel) === "."
            ? "."
            : path.posix.dirname(resolvedRel);
      sendJson(res, 200, {
        ok: true,
        root: `ws:${wsIdParam}`,
        source: "ws",
        wsId: wsIdParam,
        deviceLabel: wsInfo.label,
        currentRel: resolvedRel,
        parentRel,
        dirs,
        files,
        entries: listed.entries,
        truncated: Boolean(listed.truncated),
        offset: listed.offset,
        total: listed.total,
        nextOffset: listed.nextOffset,
        revision: listed.revision,
        blockedCount: listed.blockedCount,
      });
      return true;
    }
    if (rootParam.startsWith("pc:")) {
      const [devId, shareId = ""] = rootParam.slice(3).trim().split(":");
      if (!pcProxy?.listOwnerPcDirectory) {
        sendJson(res, 503, { error: "Подключение ПК недоступно" });
        return true;
      }
      const data = await pcProxy.listOwnerPcDirectory(owner, devId, relPath, { shareId, offset, limit, revision });
      sendJson(res, 200, data);
      return true;
    }
    const [data, pcWsList] = await Promise.all([
      storageArtifacts.listStorageDirectory(owner, agentId, relPath),
      pcProxy?.listConnectedWorkspaces ? pcProxy.listConnectedWorkspaces(owner).catch(() => []) : Promise.resolve([]),
    ]);
    const wsOnline = (workspaces?.list?.(owner) || []).filter((w) => w.online);
    sendJson(res, 200, {
      ...data,
      root: "cloud",
      source: "cloud",
      pcRoots: pcWsList.map((w) => ({
        id: w.shareId ? `pc:${w.deviceId}:${w.shareId}` : `pc:${w.deviceId}`,
        shareId: w.shareId || "",
        deviceId: w.deviceId,
        bindingId: w.bindingId,
        label: w.label,
        folderName: w.folderName,
      })),
      wsRoots: wsOnline.map((w) => ({
        id: `ws:${w.id}`,
        wsId: w.id,
        label: w.label,
        name: w.name || w.id,
      })),
    });
    return true;
  }

  // POST /app/api/storage/mkdir
  if (req.method === "POST" && pathname === "/app/api/storage/mkdir") {
    const body = await readJsonBody(req);
    const wsId = extractWsIdParam(urlObj, body);
    if (wsId) {
      if (!workspaces) {
        sendJson(res, 503, { error: "Среды недоступны" });
        return true;
      }
      if (!WS_ID_RE.test(wsId)) {
        sendJson(res, 400, { error: "Некорректный идентификатор среды" });
        return true;
      }
      const parentRel = normalizeWsRelPath(body?.parentRel ?? ".");
      if (parentRel === null) {
        sendJson(res, 400, { error: "Некорректный путь" });
        return true;
      }
      const data = await workspaces.callProjects(owner, wsId, {
        action: "mkdir",
        relPath: parentRel,
        name: body?.name,
      });
      if (data?.ok === false) {
        sendJson(res, 400, data);
        return true;
      }
      sendJson(res, 200, data);
      return true;
    }
    const data = await storageArtifacts.createStorageDir(owner, body.parentRel || ".", body.name);
    sendJson(res, 200, data);
    return true;
  }

  // POST /app/api/storage/delete
  if (req.method === "POST" && pathname === "/app/api/storage/delete") {
    const body = await readJsonBody(req);
    const wsId = extractWsIdParam(urlObj, body);
    if (wsId) {
      if (!workspaces) {
        sendJson(res, 503, { error: "Среды недоступны" });
        return true;
      }
      if (!WS_ID_RE.test(wsId)) {
        sendJson(res, 400, { error: "Некорректный идентификатор среды" });
        return true;
      }
      const targetRel = normalizeWsRelPath(body?.relPath ?? body?.path ?? "");
      if (!targetRel || targetRel === ".") {
        sendJson(res, 400, { error: "Укажи относительный путь файла или папки для удаления" });
        return true;
      }
      const data = await workspaces.callFs(owner, wsId, {
        project: ".",
        op: "delete",
        path: targetRel,
        readOnly: false,
        agentMode: false,
      });
      if (data?.ok !== true) {
        sendJson(res, 400, { ok: false, error: data?.error || "не удалось удалить объект" });
        return true;
      }
      sendJson(res, 200, { ok: true, deletedRel: targetRel });
      return true;
    }
    const data = await storageArtifacts.deleteStorageEntry(owner, body.relPath);
    sendJson(res, 200, data);
    return true;
  }

  // Chunked upload endpoints
  if (req.method === "POST" && pathname === "/app/api/storage/upload/init") {
    const body = await readJsonBody(req);
    const wsId = extractWsIdParam(urlObj, body);
    if (wsId) {
      if (!workspaces) {
        sendJson(res, 503, { error: "Среды недоступны" });
        return true;
      }
      if (!WS_ID_RE.test(wsId)) {
        sendJson(res, 400, { error: "Некорректный идентификатор среды" });
        return true;
      }
      workspaces.resolve(owner, wsId);
      const cleanName = sanitizeFilename(body?.filename, "file");
      const rawDir = String(body?.targetDir ?? body?.dirRel ?? ".").trim();
      const dirRel = normalizeWsRelPath(rawDir || ".");
      if (dirRel === null) {
        sendJson(res, 400, { error: "Некорректная целевая папка" });
        return true;
      }
      const totalSize = body?.totalSize;
      if (!Number.isSafeInteger(totalSize) || totalSize < 0) {
        sendJson(res, 400, { error: "укажи корректный размер файла в байтах" });
        return true;
      }
      const relPath = dirRel === "." ? cleanName : `${dirRel}/${cleanName}`;
      let writer;
      try {
        writer = await createWorkspaceWriter(
          args => workspaces.callFs(owner, wsId, { project: ".", readOnly: false, agentMode: false, ...args }),
          { path: relPath, overwrite: body.overwrite !== false },
        );
      } catch (err) {
        wsFailure(res, err);
        return true;
      }
      const uploadId = "wsup_" + crypto.randomBytes(12).toString("hex");
      const up = {
        id: uploadId,
        owner: String(owner),
        wsId,
        dirRel,
        relPath,
        fileName: cleanName,
        mime: guessMime(cleanName, body?.mime || ""),
        totalSize,
        receivedBytes: 0,
        writer,
      };
      wsActiveUploads.set(uploadId, up);
      waitForWsChunk(up);
      sendJson(res, 200, {
        uploadId,
        wsId,
        chunkSize: WS_UPLOAD_CHUNK_BYTES,
        supportsBase64: true,
        fileName: cleanName,
        targetDir: dirRel,
      });
      return true;
    }
    const data = await storageArtifacts.initUpload(owner, body);
    sendJson(res, 200, data);
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/storage/upload/chunk") {
    const uploadId = urlObj.searchParams.get("uploadId") || "";
    const encoding = String(urlObj.searchParams.get("encoding") || "").toLowerCase();
    if (uploadId.startsWith("wsup_")) {
      const up = claimWsUpload(uploadId, owner, res);
      if (!up) return true;
      try {
        const buf = await readUploadChunk(req, encoding, true);
        if (buf.length > up.totalSize - up.receivedBytes) {
          throw Object.assign(new Error("данные превышают заявленный размер файла"), { status: 400 });
        }
        // A browser may retry an empty binary request as base64.
        for (let off = 0; off < buf.length; off += WS_WRITE_SLICE_BYTES) {
          if (res.destroyed) throw new Error("загрузка прервана");
          await up.writer.write(buf.subarray(off, off + WS_WRITE_SLICE_BYTES));
        }
        if (res.destroyed) throw new Error("загрузка прервана");
        up.receivedBytes += buf.length;
        waitForWsChunk(up);
        sendJson(res, 200, { ok: true, receivedBytes: up.receivedBytes });
      } catch (err) {
        await abortWsUpload(up);
        wsFailure(res, err);
      }
      return true;
    }
    const buf = await readUploadChunk(req, encoding, false);
    const data = await storageArtifacts.appendUploadChunk(owner, uploadId, buf);
    sendJson(res, 200, data);
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/storage/upload/finish") {
    const body = await readJsonBody(req);
    const upId = String(body?.uploadId || "");
    if (upId.startsWith("wsup_")) {
      const up = claimWsUpload(upId, owner, res);
      if (!up) return true;
      wsActiveUploads.delete(upId);
      if (up.receivedBytes !== up.totalSize || res.destroyed) {
        await abortWsUpload(up);
        if (!res.destroyed) {
          sendJson(res, 400, {
            error: `файл загружен не полностью: ${up.receivedBytes} из ${up.totalSize} байт`,
          });
        }
        return true;
      }
      try {
        await up.writer.commit();
      } catch (err) {
        await abortWsUpload(up);
        wsFailure(res, err);
        return true;
      }
      const q = `wsId=${encodeURIComponent(up.wsId)}&path=${encodeURIComponent(up.relPath)}`;
      sendJson(res, 200, {
        ok: true,
        file: {
          id: crypto
            .createHash("sha256")
            .update(`${up.owner}:${up.wsId}:${up.relPath}`)
            .digest("hex")
            .slice(0, 16),
          source: "ws",
          wsId: up.wsId,
          name: up.fileName,
          mime: up.mime,
          kind: guessMediaKind(up.fileName, up.mime),
          size: up.receivedBytes,
          relPath: up.relPath,
          dirRel: up.dirRel,
          url: `/app/api/storage/download?${q}&inline=1`,
          downloadUrl: `/app/api/storage/download?${q}`,
        },
      });
      return true;
    }
    const data = await storageArtifacts.finishUpload(owner, agentId, body.uploadId, {
      sessionKey: body.sessionKey || "",
      sessionTitle: body.sessionTitle || "",
      recordArtifact: body.recordArtifact !== false,
    });
    sendJson(res, 200, data);
    return true;
  }

  // GET /app/api/media/:token (owner-scoped media/file streaming with Range support)
  if (req.method === "GET" && pathname.startsWith("/app/api/media/")) {
    const token = pathname.slice("/app/api/media/".length).replace(/[^a-f0-9]/gi, "");
    const entry = mediaStore.getForOwner(token, owner);
    if (!entry) {
      sendJson(res, 404, { error: "Файл не найден или недоступен" });
      return true;
    }
    let stat;
    try {
      stat = await fsp.stat(entry.realPath);
    } catch {
      sendJson(res, 404, { error: "Файл удалён с диска" });
      return true;
    }
    const inlineAllowed =
      !isActiveWebDocument(entry.name, entry.mime) &&
      (entry.kind === "image" || entry.kind === "video" || entry.kind === "audio");
    const forceDownload = urlObj.searchParams.get("download") === "1" || !inlineAllowed;
    const safeAscii = entry.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const encodedName = encodeURIComponent(entry.name);
    const disposition = `${forceDownload ? "attachment" : "inline"}; filename="${safeAscii}"; filename*=UTF-8''${encodedName}`;
    const rangeHeader = !forceDownload ? String(req.headers.range || "") : "";
    const mRange = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
    if (mRange && stat.size > 0) {
      let start = mRange[1] ? Number(mRange[1]) : 0;
      let end = mRange[2] ? Number(mRange[2]) : stat.size - 1;
      if (!mRange[1] && mRange[2]) {
        start = Math.max(0, stat.size - Number(mRange[2]));
        end = stat.size - 1;
      }
      if (start >= stat.size || start > end) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        res.end();
        return true;
      }
      end = Math.min(stat.size - 1, end);
      res.writeHead(206, {
        "Content-Type": entry.mime,
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
        "Content-Length": String(end - start + 1),
        "Content-Disposition": disposition,
        "Content-Security-Policy": FILE_SANDBOX_CSP,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      const stream = fs.createReadStream(entry.realPath, { start, end });
      stream.on("error", () => { try { res.destroy(); } catch {} });
      stream.pipe(res);
      return true;
    }
    res.writeHead(200, {
      "Content-Type": entry.mime,
      "Content-Length": String(stat.size),
      "Accept-Ranges": "bytes",
      "Content-Disposition": disposition,
      "Content-Security-Policy": FILE_SANDBOX_CSP,
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
    });
    const stream = fs.createReadStream(entry.realPath);
    stream.on("error", () => { try { res.destroy(); } catch {} });
    stream.pipe(res);
    return true;
  }

  return false;
}
