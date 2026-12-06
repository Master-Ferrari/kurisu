import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_OPENCLAW_DIR =
  process.env.OPENCLAW_STATE_DIR || "/home/nv1c56f5f39540/.openclaw";
const DEFAULT_USER_BASE = process.env.AMADEUS_VM_USER_BASE || "/home/nv1c56f5f39540/.openclaw/user-repos";
const DEFAULT_DIST_ROOT = "/opt/kurisu-connect/dist";

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);
const AUDIO_EXTS = new Set([".mp3", ".ogg", ".oga", ".opus", ".wav", ".m4a", ".flac"]);
const VIDEO_EXTS = new Set([".mp4", ".webm", ".mov", ".mkv"]);

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/opus",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/plain; charset=utf-8",
  ".py": "text/plain; charset=utf-8",
  ".cs": "text/plain; charset=utf-8",
  ".csproj": "application/xml; charset=utf-8",
  ".sln": "text/plain; charset=utf-8",
  ".gd": "text/plain; charset=utf-8",
  ".tscn": "text/plain; charset=utf-8",
  ".tres": "text/plain; charset=utf-8",
  ".yml": "text/plain; charset=utf-8",
  ".yaml": "text/plain; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".ini": "text/plain; charset=utf-8",
  ".cfg": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".sh": "text/plain; charset=utf-8",
  ".ps1": "text/plain; charset=utf-8",
  ".sql": "text/plain; charset=utf-8",
  ".exe": "application/octet-stream",
  ".dmg": "application/octet-stream",
  ".app": "application/octet-stream",
};

const BLOCKED_BASENAME_RE = /^(openclaw\.json.*|\.env.*|id_rsa.*|id_ed25519.*|.*\.(key|pem|p12|pfx)|authorized_keys|shadow|passwd)$/i;
const BLOCKED_SEGMENT_RE = /(?:^|\/)(\.ssh|\.gnupg|\.system_generated|credentials|secrets?)(?:\/|$)/i;

// Matches OpenClaw inline media directives: "MEDIA:/abs/path/file.png" or "MEDIA: /abs/path/file.png"
export const MEDIA_LINE_RE = /(?:^|\n)[ \t]*MEDIA:[ \t]*([^\n\r]+?)(?=[ \t]*(?:\n|$))/g;

export function guessMime(filePath, explicitMime = "") {
  if (explicitMime && typeof explicitMime === "string" && explicitMime.includes("/")) {
    return explicitMime;
  }
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

export function guessMediaKind(filePath, mime = "") {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  const m = String(mime || "").toLowerCase();
  if (IMAGE_EXTS.has(ext) || m.startsWith("image/")) return "image";
  if (AUDIO_EXTS.has(ext) || m.startsWith("audio/")) return "audio";
  if (VIDEO_EXTS.has(ext) || m.startsWith("video/")) return "video";
  return "file";
}

/** Clean OpenClaw generated filenames like "steins-gate---79b76f61-6225-41ee-ba2f-e024d34599f5.png" -> "steins-gate.png" */
export function prettifyFilename(rawName) {
  const base = path.basename(String(rawName || "file"));
  return base.replace(/---[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\.[^.]+$|$)/i, "");
}

export function stripMediaDirectives(text) {
  if (typeof text !== "string" || !text) return { cleanText: "", paths: [] };
  const paths = [];
  const clean = text
    .replace(MEDIA_LINE_RE, (_m, rawPath) => {
      const p = String(rawPath || "").trim().replace(/^["'`]|["'`]$/g, "");
      if (p) paths.push(p);
      return "";
    })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanText: clean, paths };
}

const MARKDOWN_DELIVERABLE_EXT_RE =
  /\.(?:png|jpe?g|webp|gif|bmp|svg|mp3|ogg|oga|opus|wav|m4a|flac|mp4|webm|mov|mkv|pdf|md|markdown|txt|csv|tsv|html|htm|docx?|xlsx?|pptx?|odt|ods|rtf|epub|zip|tar|gz|tgz|7z|rar|ics|stl|obj|glb|gltf|fbx|blend|psd|ai|fig|apk|exe|dmg|deb|msi)$/i;
const DOWNLOAD_LABEL_RE = /(?:скача|загруз|открыт|файл|архив|видео|ролик|картин|изображ|документ|download|open|file|video|image|archive|mp4|gif|png|pdf|zip)/i;
const CODE_LINE_HASH_RE = /#L\d+(?:-L?\d+)?$/i;

function normalizeLocalMdTarget(rawTarget) {
  let t = String(rawTarget || "").trim();
  if (!t) return "";
  if (t.startsWith("<") && t.endsWith(">")) t = t.slice(1, -1).trim();
  if (/^(?:file|sandbox):\/\//i.test(t)) {
    t = t.replace(/^(?:file|sandbox):\/\/(?:localhost)?/i, "");
  } else if (/^sandbox:(?=\/|~\/)/i.test(t)) {
    t = t.replace(/^sandbox:/i, "");
  }
  t = t.split(/[?#]/)[0];
  try {
    t = decodeURIComponent(t);
  } catch {}
  if (!t.startsWith("/") && !t.startsWith("~/")) return "";
  return t;
}

/**
 * Extracts local filesystem paths referenced via Markdown image embeds `![alt](/repo/a.png)`
 * or deliverable file links `[label](sandbox:/repo/a.mp4)` outside fenced/inline code blocks.
 */
export function extractMarkdownMediaRefs(text) {
  if (typeof text !== "string" || !text) return [];
  const refs = [];
  const lines = text.split(/\r?\n/);
  let inFence = false;
  const mdRe = /(!?)\[([^\]]*)\]\(([^)\n]+)\)/g;
  for (const line of lines) {
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    // Mask inline code spans so examples in backticks are never parsed as attachments
    const unmasked = line.replace(/`[^`]*`/g, (m) => " ".repeat(m.length));
    let m;
    mdRe.lastIndex = 0;
    while ((m = mdRe.exec(unmasked)) !== null) {
      const isImage = m[1] === "!";
      const label = m[2];
      const rawTarget = m[3].trim();
      if (!isImage && CODE_LINE_HASH_RE.test(rawTarget)) continue;
      const localPath = normalizeLocalMdTarget(rawTarget);
      if (!localPath) continue;
      if (!isImage && !MARKDOWN_DELIVERABLE_EXT_RE.test(localPath) && !DOWNLOAD_LABEL_RE.test(label)) {
        continue;
      }
      refs.push({
        isImage,
        rawMatch: m[0],
        label,
        path: localPath,
      });
    }
  }
  return refs;
}

/**
 * Removes raw Markdown image embeds `![alt](localPath)` whose files were resolved and attached.
 */
export function stripResolvedMarkdownImages(text, resolvedPathsSet) {
  if (typeof text !== "string" || !text || !resolvedPathsSet?.size) return String(text || "");
  const lines = text.split(/\r?\n/);
  let inFence = false;
  const imgRe = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
  const out = [];
  for (const line of lines) {
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    let changed = false;
    const nextLine = line.replace(imgRe, (full, _alt, rawTarget) => {
      const localPath = normalizeLocalMdTarget(rawTarget);
      if (localPath && resolvedPathsSet.has(localPath)) {
        changed = true;
        return "";
      }
      return full;
    });
    if (changed && !nextLine.trim()) continue;
    out.push(changed ? nextLine.replace(/[ \t]{2,}/g, " ").trimEnd() : nextLine);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function extractPathsFromUnknown(val, out) {
  if (!val) return;
  if (typeof val === "string") {
    const { paths } = stripMediaDirectives(val);
    for (const p of paths) out.push({ path: p });
    // Also detect tools.message({ media: "/..." }) inside exec tool calls
    const msgMediaRe = /media\s*:\s*["'`]([^"'`\n]+)["'`]/g;
    let m;
    while ((m = msgMediaRe.exec(val)) !== null) {
      if (m[1] && (m[1].startsWith("/") || m[1].startsWith("~"))) {
        const fnMatch = val.match(/filename\s*:\s*["'`]([^"'`\n]+)["'`]/);
        out.push({ path: m[1], filename: fnMatch?.[1] || "" });
      }
    }
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) extractPathsFromUnknown(item, out);
    return;
  }
  if (typeof val === "object") {
    for (const k of ["media", "mediaPath", "filePath", "file_path", "outputPath", "imagePath"]) {
      if (typeof val[k] === "string" && (val[k].startsWith("/") || val[k].startsWith("~"))) {
        out.push({
          path: val[k],
          filename: typeof val.filename === "string" ? val.filename : "",
          mime: typeof val.mimeType === "string" ? val.mimeType : typeof val.contentType === "string" ? val.contentType : "",
        });
      }
    }
    if (typeof val.input === "string") extractPathsFromUnknown(val.input, out);
    if (typeof val.text === "string") extractPathsFromUnknown(val.text, out);
    if (val.arguments && typeof val.arguments === "object") extractPathsFromUnknown(val.arguments, out);
    if (val.details && typeof val.details === "object") extractPathsFromUnknown(val.details, out);
  }
}

export function extractRawMediaRefsFromMessage(m) {
  const refs = [];
  if (!m || typeof m !== "object") return refs;
  if (Array.isArray(m.openclawDelivery?.mediaUrls)) {
    for (const u of m.openclawDelivery.mediaUrls) {
      if (typeof u === "string" && (u.startsWith("/") || u.startsWith("~"))) {
        refs.push({ path: u });
      }
    }
  }
  if (typeof m.content === "string") {
    extractPathsFromUnknown(m.content, refs);
  } else if (Array.isArray(m.content)) {
    for (const block of m.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        const { paths } = stripMediaDirectives(block.text);
        for (const p of paths) refs.push({ path: p });
      } else if (block.type === "image" || block.type === "file" || block.type === "document") {
        const p = block.path || block.filePath || block.mediaPath || block.source?.path || block.url;
        if (typeof p === "string" && (p.startsWith("/") || p.startsWith("~"))) {
          refs.push({
            path: p,
            filename: block.filename || block.name || "",
            mime: block.mimeType || block.mediaType || block.source?.media_type || "",
          });
        }
      } else if (block.type === "toolCall") {
        extractPathsFromUnknown(block.arguments, refs);
      }
    }
  }
  if (m.details) extractPathsFromUnknown(m.details, refs);
  return refs;
}

function isWithinDir(fileRealPath, dirPath) {
  if (!dirPath) return false;
  let dirReal;
  try {
    dirReal = fs.realpathSync(dirPath);
  } catch {
    return false;
  }
  const rel = path.relative(dirReal, fileRealPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isRawPathWithinDir(absFilePath, dirPath) {
  if (!dirPath || !absFilePath) return false;
  let dirResolved;
  try {
    dirResolved = fs.realpathSync(dirPath);
  } catch {
    dirResolved = path.resolve(dirPath);
  }
  const rel = path.relative(dirResolved, path.resolve(absFilePath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function createMediaStore({
  openclawDir = DEFAULT_OPENCLAW_DIR,
  userBase = DEFAULT_USER_BASE,
  distRoot = DEFAULT_DIST_ROOT,
  agyBrainDir = "",
  maxEntries = 2000,
} = {}) {
  const resolvedAgyBrainDir =
    agyBrainDir || path.join(path.dirname(openclawDir), ".gemini", "antigravity-cli", "brain");
  /** @type {Map<string, { token: string, owner: string, realPath: string, name: string, mime: string, kind: string, size: number }>} */
  const registry = new Map();

  function expandHome(p) {
    if (p.startsWith("~/")) {
      const home = path.dirname(openclawDir);
      return path.join(home, p.slice(2));
    }
    return p;
  }

  function getAllowedRootsForOwner(owner, agentId) {
    const allowedRoots = [
      path.join(openclawDir, "media"),
      path.join(openclawDir, "tmp"),
      path.join(openclawDir, "delivery-queue-media"),
      path.join(userBase, String(owner)),
      "/tmp",
    ];
    if (agentId === "admin") {
      allowedRoots.push(
        path.join(openclawDir, "workspace-admin"),
        path.join(openclawDir, "workspace"),
        resolvedAgyBrainDir,
        distRoot
      );
    } else {
      allowedRoots.push(path.join(openclawDir, "workspace"));
    }
    return allowedRoots;
  }

  function isPathAllowedForOwner(realPath, owner, agentId, { allowNonExistent = false } = {}) {
    const normalized = realPath.replace(/\\/g, "/");
    const base = path.basename(realPath);
    if (BLOCKED_BASENAME_RE.test(base) || BLOCKED_SEGMENT_RE.test(normalized)) {
      return false;
    }
    const checkFn = allowNonExistent ? isRawPathWithinDir : isWithinDir;
    const legacySharedRepos = path.join(openclawDir, "workspace", "repos");
    if (checkFn(realPath, legacySharedRepos)) {
      return false;
    }
    if (checkFn(realPath, userBase) && !checkFn(realPath, path.join(userBase, String(owner)))) {
      return false;
    }
    const allowedRoots = getAllowedRootsForOwner(owner, agentId);
    return allowedRoots.some((root) => checkFn(realPath, root));
  }

  function registerFile(owner, agentId, rawPath, { filename = "", mime = "", includeMissing = false } = {}) {
    if (!rawPath || typeof rawPath !== "string") return null;
    const expanded = expandHome(rawPath.trim());
    if (!path.isAbsolute(expanded)) return null;
    let realPath;
    let stat;
    try {
      realPath = fs.realpathSync(expanded);
      stat = fs.statSync(realPath);
    } catch {
      if (!includeMissing) return null;
      const resolvedMissing = path.resolve(expanded);
      if (!isPathAllowedForOwner(resolvedMissing, owner, agentId, { allowNonExistent: true })) return null;
      const resolvedMime = guessMime(filename || resolvedMissing, mime);
      const kind = guessMediaKind(filename || resolvedMissing, resolvedMime);
      const name = prettifyFilename(filename || path.basename(resolvedMissing));
      const token =
        "missing_" +
        crypto
          .createHash("sha256")
          .update(`${owner}:${resolvedMissing}`)
          .digest("hex")
          .slice(0, 16);
      return { token, name, mime: resolvedMime, kind, size: 0, missing: true };
    }
    if (!stat.isFile() || stat.size <= 0 || stat.size > 4 * 1024 * 1024 * 1024) return null;
    if (!isPathAllowedForOwner(realPath, owner, agentId)) return null;

    const token = crypto
      .createHash("sha256")
      .update(`${owner}:${realPath}`)
      .digest("hex")
      .slice(0, 24);
    const resolvedMime = guessMime(filename || realPath, mime);
    const kind = guessMediaKind(filename || realPath, resolvedMime);
    const name = prettifyFilename(filename || path.basename(realPath));

    const entry = {
      token,
      owner: String(owner),
      realPath,
      name,
      mime: resolvedMime,
      kind,
      size: stat.size,
    };
    if (registry.has(token)) registry.delete(token);
    registry.set(token, entry);
    if (registry.size > maxEntries) {
      const oldest = registry.keys().next().value;
      if (oldest) registry.delete(oldest);
    }

    return {
      token,
      name,
      mime: resolvedMime,
      kind,
      size: stat.size,
      url: `/app/api/media/${token}`,
      downloadUrl: `/app/api/media/${token}?download=1`,
    };
  }

  function getForOwner(token, owner) {
    const entry = registry.get(String(token || ""));
    if (!entry || entry.owner !== String(owner)) return null;
    return entry;
  }

  function readSessionManagedRecords(sessionKey) {
    const sqlitePath = path.join(openclawDir, "state", "openclaw.sqlite");
    if (!fs.existsSync(sqlitePath)) return [];
    let db;
    try {
      db = new DatabaseSync(sqlitePath, { open: true, readOnly: true });
      const rows = db
        .prepare(
          `SELECT message_id, original_media_root, original_media_subdir, original_media_id,
                  original_filename, original_content_type, created_at
           FROM managed_outgoing_image_records
           WHERE session_key = ?
           ORDER BY created_at ASC`
        )
        .all(sessionKey);
      return rows
        .map((r) => ({
          messageId: r.message_id || "",
          path: path.join(
            r.original_media_root || path.join(openclawDir, "media"),
            r.original_media_subdir || "",
            r.original_media_id || ""
          ),
          filename: r.original_filename || r.original_media_id || "",
          mime: r.original_content_type || "",
        }))
        .filter((x) => x.path);
    } catch {
      return [];
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  return {
    registerFile,
    getForOwner,
    readSessionManagedRecords,
  };
}
