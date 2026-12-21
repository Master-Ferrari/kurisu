import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveDefaultUserBase } from "./sandbox.mjs";

export function createDraftAttachmentHelper({
  owner,
  userBase = resolveDefaultUserBase(),
  mediaStore,
  resolveFile,
}) {
  const ownerStr = String(owner || "");
  const ownerRoot = path.resolve(userBase, ownerStr);

  function relPathFromOwnerRoot(absPath) {
    if (!absPath) return "";
    let rootReal = ownerRoot;
    let fileReal = path.resolve(absPath);
    try {
      rootReal = fs.realpathSync(ownerRoot);
    } catch {}
    try {
      fileReal = fs.realpathSync(absPath);
    } catch {}
    const rel = path.relative(rootReal, fileReal);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "";
    return rel.replace(/\\/g, "/");
  }

  function absPathFromOwnerRel(relPath) {
    if (typeof relPath !== "string" || !relPath.trim()) return "";
    const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanRel) return "";
    const candidate = path.resolve(ownerRoot, cleanRel);
    const relCheck = path.relative(ownerRoot, candidate);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) return "";
    return candidate;
  }

  function tokenForRealPath(absPath) {
    if (!absPath) return "";
    let realPath = absPath;
    try {
      realPath = fs.realpathSync(absPath);
    } catch {}
    return crypto
      .createHash("sha256")
      .update(`${ownerStr}:${realPath}`)
      .digest("hex")
      .slice(0, 24);
  }

  function buildFallbackMaps(storedList = []) {
    const byToken = new Map();
    const byId = new Map();
    if (!Array.isArray(storedList)) return { byToken, byId };
    for (const item of storedList) {
      if (!item || typeof item !== "object") continue;
      const absPath =
        typeof item.absPath === "string" && path.isAbsolute(item.absPath)
          ? item.absPath
          : absPathFromOwnerRel(item.relPath);
      if (!absPath) continue;
      const tok = tokenForRealPath(absPath);
      const rec = { ...item, absPath };
      if (tok && !byToken.has(tok)) byToken.set(tok, rec);
      const id = typeof item.id === "string" ? item.id.trim() : "";
      if (id && !byId.has(id)) byId.set(id, rec);
    }
    return { byToken, byId };
  }

  function resolveOne(raw, { byToken = null, byId = null, allowAbsPath = false } = {}) {
    if (!raw || typeof raw !== "object") return null;
    let absPath = "";
    let hintName = typeof raw.name === "string" ? raw.name.trim() : "";
    let hintMime = typeof raw.mime === "string" ? raw.mime.trim() : "";

    if (allowAbsPath && typeof raw.absPath === "string" && path.isAbsolute(raw.absPath)) {
      absPath = raw.absPath;
    }
    if (!absPath && typeof raw.relPath === "string" && raw.relPath.trim()) {
      absPath = absPathFromOwnerRel(raw.relPath);
    }
    if (!absPath && typeof raw.token === "string" && raw.token.trim()) {
      const cleanTok = raw.token.trim();
      const entry = mediaStore.getForOwner(cleanTok, ownerStr);
      if (entry?.realPath) {
        absPath = entry.realPath;
        if (!hintName) hintName = entry.name || "";
        if (!hintMime) hintMime = entry.mime || "";
      } else if (byToken?.has(cleanTok)) {
        const prev = byToken.get(cleanTok);
        absPath = prev.absPath || "";
        if (!hintName) hintName = prev.name || "";
        if (!hintMime) hintMime = prev.mime || "";
      }
    }
    if (!absPath && typeof raw.id === "string" && raw.id.trim() && byId?.has(raw.id.trim())) {
      const prev = byId.get(raw.id.trim());
      absPath = prev.absPath || "";
      if (!hintName) hintName = prev.name || "";
      if (!hintMime) hintMime = prev.mime || "";
    }
    if (!absPath) return null;

    const reg = resolveFile(absPath, { filename: hintName, mime: hintMime });
    if (!reg) return null;
    const entry = mediaStore.getForOwner(reg.token, ownerStr);
    const canonicalAbs = entry?.realPath || absPath;
    const canonicalRel = relPathFromOwnerRoot(canonicalAbs);
    const rawId = typeof raw.id === "string" ? raw.id.trim().slice(0, 80) : "";
    const id = rawId || `att_${reg.token.slice(0, 12)}`;

    return {
      stored: {
        id,
        absPath: canonicalAbs,
        relPath: canonicalRel,
        name: reg.name,
        mime: reg.mime,
        kind: reg.kind,
        size: reg.size,
      },
      client: {
        id,
        name: reg.name,
        mime: reg.mime,
        kind: reg.kind,
        size: reg.size,
        relPath: canonicalRel,
        token: reg.token,
        url: reg.url,
        downloadUrl: reg.downloadUrl,
      },
    };
  }

  function resolveList(rawList, { fallbackStored = [], allowAbsPath = false, maxItems = 50 } = {}) {
    if (!Array.isArray(rawList) || !rawList.length) return { stored: [], client: [] };
    const { byToken, byId } = buildFallbackMaps(fallbackStored);
    const stored = [];
    const client = [];
    const seen = new Set();
    for (const raw of rawList) {
      const resolved = resolveOne(raw, { byToken, byId, allowAbsPath });
      if (!resolved) continue;
      if (seen.has(resolved.stored.absPath)) continue;
      seen.add(resolved.stored.absPath);
      stored.push(resolved.stored);
      client.push(resolved.client);
      if (stored.length >= maxItems) break;
    }
    return { stored, client };
  }

  function hydrateList(rawStoredList) {
    return resolveList(rawStoredList, { allowAbsPath: true }).client;
  }

  function mergeLists(primaryRaw = [], secondaryRaw = [], { allowAbsPath = true, maxItems = 50 } = {}) {
    const combined = [
      ...(Array.isArray(primaryRaw) ? primaryRaw : []),
      ...(Array.isArray(secondaryRaw) ? secondaryRaw : []),
    ];
    return resolveList(combined, { allowAbsPath, maxItems });
  }

  function resolveFallbackToken(token, storedList = []) {
    const cleanTok = typeof token === "string" ? token.trim() : "";
    if (!cleanTok || !Array.isArray(storedList) || !storedList.length) return null;
    const { byToken } = buildFallbackMaps(storedList);
    const prev = byToken.get(cleanTok);
    if (!prev?.absPath) return null;
    const reg = resolveFile(prev.absPath, { filename: prev.name || "", mime: prev.mime || "" });
    if (!reg) return null;
    return mediaStore.getForOwner(reg.token, ownerStr);
  }

  function buildOwnerDraftMaps(allDraftStates = {}) {
    const drafts = {};
    const draftAttachments = {};
    for (const [k, st] of Object.entries(allDraftStates || {})) {
      if (!st || typeof st !== "object") continue;
      if (st.text) drafts[k] = st.text;
      if (Array.isArray(st.attachments) && st.attachments.length) {
        const hydrated = hydrateList(st.attachments);
        if (hydrated.length) draftAttachments[k] = hydrated;
      }
    }
    return { drafts, draftAttachments };
  }

  return {
    resolveList,
    hydrateList,
    mergeLists,
    resolveFallbackToken,
    buildOwnerDraftMaps,
  };
}
