import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { createVmDirectory, listVmDirectories } from "../vm-browser.mjs";
import { readJsonBody, readRawBody, sendJson } from "./helpers.mjs";

const INSTALLER_FILES = {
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
  vmOpts,
  adminService,
  agyBackend,
  stateStore,
  storageArtifacts,
  mediaStore,
  syncAgySessionArtifacts,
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
    const absPath = path.join(distRoot, spec.file);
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
    const rootId = urlObj.searchParams.get("root") || "";
    const relPath = urlObj.searchParams.get("path") || ".";
    const data = await listVmDirectories(owner, rootId, relPath, vmOpts);
    sendJson(res, 200, data);
    return true;
  }

  // POST /app/api/vm/mkdir
  if (req.method === "POST" && pathname === "/app/api/vm/mkdir") {
    const body = await readJsonBody(req);
    const created = await createVmDirectory(owner, body.rootId || "", body.parentRel || ".", body.name, vmOpts);
    sendJson(res, 200, { ok: true, created });
    return true;
  }

  // GET /app/api/artifacts
  if (req.method === "GET" && pathname === "/app/api/artifacts") {
    if (adminService.hasAgyAccess(owner)) {
      const agyList = agyBackend.listSessionsForOwner(owner, stateStore);
      for (const s of agyList) {
        await syncAgySessionArtifacts(owner, agentId, s.key).catch(() => {});
      }
    }
    const data = await storageArtifacts.listArtifacts(owner, agentId);
    sendJson(res, 200, data);
    return true;
  }

  // GET /app/api/artifact-text?path=... (read a text/markdown file safely via mediaStore jail)
  if (req.method === "GET" && pathname === "/app/api/artifact-text") {
    const rawPath = urlObj.searchParams.get("path") || "";
    const reg = mediaStore.registerFile(owner, agentId, rawPath);
    if (!reg) {
      sendJson(res, 404, { error: "Файл не найден или недоступен" });
      return true;
    }
    const entry = mediaStore.getForOwner(reg.token, owner);
    if (!entry) {
      sendJson(res, 404, { error: "Файл недоступен" });
      return true;
    }
    if (entry.size > 512 * 1024) {
      sendJson(res, 413, { error: "Файл слишком большой для предпросмотра (> 512 КБ)" });
      return true;
    }
    const content = await fsp.readFile(entry.realPath, "utf8");
    sendJson(res, 200, {
      ok: true,
      name: entry.name,
      size: entry.size,
      url: reg.url,
      downloadUrl: reg.downloadUrl,
      content,
    });
    return true;
  }

  // POST /app/api/artifacts/delete (cloud artifacts only)
  if (req.method === "POST" && pathname === "/app/api/artifacts/delete") {
    const body = await readJsonBody(req);
    const result = await storageArtifacts.deleteCloudArtifact(owner, body.id);
    sendJson(res, 200, result);
    return true;
  }

  // GET /app/api/storage/list?path=...
  if (req.method === "GET" && pathname === "/app/api/storage/list") {
    const relPath = urlObj.searchParams.get("path") || ".";
    const data = await storageArtifacts.listStorageDirectory(owner, agentId, relPath);
    sendJson(res, 200, data);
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
    const buf = await readRawBody(req, 10 * 1024 * 1024);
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
