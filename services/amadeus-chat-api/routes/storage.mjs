import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { resolveSandboxHostPath } from "../sandbox.mjs";
import { createVmDirectory, listVmDirectories } from "../vm-browser.mjs";
import { readJsonBody, readRawBody, sendJson } from "./helpers.mjs";

import { hub } from "../hub.mjs";
const INSTALLER_FILES = {
  ios: { file: "Amadeus-iOS.ipa", downloadName: "Amadeus-iOS.ipa" },
  windows: { file: "KurisuConnect.exe", downloadName: "Amadeus-Windows.exe" },
  "darwin-arm64": { file: "Amadeus-macOS-arm64.dmg", downloadName: "Amadeus-macOS-arm64.dmg" },
  "darwin-x64": { file: "Amadeus-macOS-x86_64.dmg", downloadName: "Amadeus-macOS-x86_64.dmg" },
  android: { file: "Amadeus-Android.apk", downloadName: "Amadeus-Android.apk" },
};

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

  // GET /app/api/vm/dirs?root=...&path=...
  if (req.method === "GET" && pathname === "/app/api/vm/dirs") {
    if (adminService && !adminService.getRights(owner).exec) {
      sendJson(res, 403, { error: "среда сервер Amadeus доступна только пользователям с правом exec вм" });
      return true;
    }
    const rootId = urlObj.searchParams.get("root") || "";
    const relPath = urlObj.searchParams.get("path") || ".";
    const data = await listVmDirectories(owner, rootId, relPath, vmOpts);
    sendJson(res, 200, data);
    return true;
  }

  // POST /app/api/vm/mkdir
  if (req.method === "POST" && pathname === "/app/api/vm/mkdir") {
    if (adminService && !adminService.getRights(owner).exec) {
      sendJson(res, 403, { error: "среда сервер Amadeus доступна только пользователям с правом exec вм" });
      return true;
    }
    const body = await readJsonBody(req);
    const created = await createVmDirectory(owner, body.rootId || "", body.parentRel || ".", body.name, vmOpts);
    sendJson(res, 200, { ok: true, created });
    return true;
  }

  // GET /app/api/artifacts
  if (req.method === "GET" && pathname === "/app/api/artifacts") {
    const data = await storageArtifacts.listArtifacts(owner, agentId);
    sendJson(res, 200, data);
    return true;
  }

  // GET /app/api/artifact-text?path=...&sessionKey=...&deviceId=... (read text/markdown/code safely from VM jail OR connected PC)
  if (req.method === "GET" && pathname === "/app/api/artifact-text") {
    const rawPath = urlObj.searchParams.get("path") || "";
    const sessionKey = urlObj.searchParams.get("sessionKey") || "";
    const deviceId = urlObj.searchParams.get("deviceId") || "";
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
    sendJson(res, 404, { error: "Файл не найден или недоступен" });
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
      pcFile.kind === "image" ||
      pcFile.kind === "video" ||
      pcFile.kind === "audio" ||
      /^text\/|^application\/(?:json|xml|javascript|x-yaml|toml)/i.test(pcFile.mime);
    const forceDownload = urlObj.searchParams.get("download") === "1" || !inlineAllowed;
    const safeAscii = pcFile.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const encodedName = encodeURIComponent(pcFile.name);
    const disposition = `${forceDownload ? "attachment" : "inline"}; filename="${safeAscii}"; filename*=UTF-8''${encodedName}`;
    res.writeHead(200, {
      "Content-Type": pcFile.mime,
      "Content-Length": String(pcFile.size),
      "Content-Disposition": disposition,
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

  // GET /app/api/storage/list?root=...&path=...
  if (req.method === "GET" && pathname === "/app/api/storage/list") {
    const rootParam = String(urlObj.searchParams.get("root") || "").trim();
    const relPath = urlObj.searchParams.get("path") || ".";
    if (rootParam.startsWith("pc:")) {
      const [devId, shareId = ""] = rootParam.slice(3).trim().split(":");
      if (!pcProxy?.listOwnerPcDirectory) {
        sendJson(res, 503, { error: "Подключение ПК недоступно" });
        return true;
      }
      const data = await pcProxy.listOwnerPcDirectory(owner, devId, relPath, { shareId });
      sendJson(res, 200, data);
      return true;
    }
    const [data, pcWsList] = await Promise.all([
      storageArtifacts.listStorageDirectory(owner, agentId, relPath),
      pcProxy?.listConnectedWorkspaces ? pcProxy.listConnectedWorkspaces(owner).catch(() => []) : Promise.resolve([]),
    ]);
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
    });
    return true;
  }

  // POST /app/api/storage/mkdir
  if (req.method === "POST" && pathname === "/app/api/storage/mkdir") {
    const body = await readJsonBody(req);
    const data = await storageArtifacts.createStorageDir(owner, body.parentRel || ".", body.name);
    sendJson(res, 200, data);
    return true;
  }

  // POST /app/api/storage/delete
  if (req.method === "POST" && pathname === "/app/api/storage/delete") {
    const body = await readJsonBody(req);
    const data = await storageArtifacts.deleteStorageEntry(owner, body.relPath);
    sendJson(res, 200, data);
    return true;
  }

  // Chunked upload endpoints
  if (req.method === "POST" && pathname === "/app/api/storage/upload/init") {
    const body = await readJsonBody(req);
    const data = await storageArtifacts.initUpload(owner, body);
    sendJson(res, 200, data);
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/storage/upload/chunk") {
    const uploadId = urlObj.searchParams.get("uploadId") || "";
    const encoding = String(urlObj.searchParams.get("encoding") || "").toLowerCase();
    const maxBody = encoding === "base64" ? 12 * 1024 * 1024 : 10 * 1024 * 1024;
    let buf = await readRawBody(req, maxBody);
    if (encoding === "base64") {
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      let b64 = "";
      if (ct.includes("application/json")) {
        let parsed;
        try {
          parsed = buf.length ? JSON.parse(buf.toString("utf8")) : {};
        } catch {
          sendJson(res, 400, { error: "Некорректный JSON-чанк" });
          return true;
        }
        b64 = String(parsed?.dataBase64 || "").replace(/\s+/g, "");
      } else {
        b64 = buf.toString("ascii").replace(/\s+/g, "");
      }
      if (b64 && !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
        sendJson(res, 400, { error: "Некорректный base64-чанк" });
        return true;
      }
      buf = b64 ? Buffer.from(b64, "base64") : Buffer.alloc(0);
    }
    const data = await storageArtifacts.appendUploadChunk(owner, uploadId, buf);
    sendJson(res, 200, data);
    return true;
  }

  if (req.method === "POST" && pathname === "/app/api/storage/upload/finish") {
    const body = await readJsonBody(req);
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
    const inlineAllowed = entry.kind === "image" || entry.kind === "video" || entry.kind === "audio";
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
