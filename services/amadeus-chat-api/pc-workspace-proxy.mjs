import crypto from "node:crypto";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { guessMediaKind, guessMime } from "./media-store.mjs";
import { isValidOwner } from "./user-scope.mjs";

const BLOCKED_PC_BASENAME_RE = /^(openclaw\.json.*|\.env.*|id_rsa.*|id_ed25519.*|.*\.(key|pem|p12|pfx)|authorized_keys|shadow|passwd)$/i;
const BLOCKED_PC_SEGMENT_RE = /(?:^|\/)(\.ssh|\.gnupg|credentials)(?:\/|$)/i;

const DEFAULT_MOUNTS_ROOT =
  process.env.AMADEUS_MOUNTS_ROOT || "/run/amadeus-workspaces";
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  "dist",
  "build",
  "target",
  ".cache",
  ".idea",
]);

const MAX_READ_BYTES = 128 * 1024;
const MAX_READ_LINES = 400;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_DIFF_SNAPSHOT_BYTES = 128 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_SEARCH_MATCHES = 50;
const MAX_SEARCH_FILES = 250;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_EXEC_CMD_BYTES = 4096;
const MAX_EXEC_OUT_CHARS = 32 * 1024;
const MAX_CONTEXT_DOC_CHARS = 6000;

function withTimeout(promise, ms, label = "operation") {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]);
}

function isInsideRoot(rootReal, targetPath) {
  const rel = path.relative(rootReal, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function safeResolvePath(rootReal, relPath = ".", { allowMissing = false } = {}) {
  if (typeof relPath !== "string") throw new Error("Path must be a string");
  const normalized = relPath.trim() === "" ? "." : relPath.replace(/\\/g, "/");
  if (normalized.includes("\0")) throw new Error("Invalid null byte in path");
  if (path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    throw new Error("Absolute paths are not allowed; use paths relative to the mounted project root");
  }
  const candidate = path.resolve(rootReal, normalized);
  if (!isInsideRoot(rootReal, candidate)) throw new Error("Path escapes the mounted Amadeus project root");
  try {
    const realTarget = await fsp.realpath(candidate);
    if (!isInsideRoot(rootReal, realTarget)) throw new Error("Symlink escapes mounted project root");
    return realTarget;
  } catch (err) {
    if (!allowMissing || err?.code !== "ENOENT") throw err;
    let probe = path.dirname(candidate);
    const missing = [path.basename(candidate)];
    while (true) {
      try {
        const realParent = await fsp.realpath(probe);
        if (!isInsideRoot(rootReal, realParent)) throw new Error("Parent escapes mounted project root");
        return path.join(realParent, ...missing.reverse());
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
        const next = path.dirname(probe);
        if (next === probe) throw new Error("Cannot resolve parent directory");
        missing.push(path.basename(probe));
        probe = next;
      }
    }
  }
}

async function readSmallUtf8Safe(filePath, maxBytes = MAX_DIFF_SNAPSHOT_BYTES) {
  try {
    const st = await fsp.stat(filePath);
    if (!st.isFile()) return { existed: false, content: null };
    if (st.size > maxBytes) return { existed: true, content: null };
    const buf = await fsp.readFile(filePath);
    if (buf.subarray(0, 1024).includes(0)) return { existed: true, content: null };
    return { existed: true, content: buf.toString("utf8") };
  } catch {
    return { existed: false, content: null };
  }
}

// Relay binding IDs survive reconnects. A hostname alone can identify a legacy
// workspace only when exactly one online device has that name.
export function findOnlinePc(devices, { bindingId, deviceId, deviceLabel }) {
  if (bindingId) return devices.find(d => d.binding === bindingId || (!d.binding && d.id === bindingId));
  if (deviceId) return devices.find(d => d.id === deviceId);
  const label = String(deviceLabel || "").trim().toLowerCase();
  const matches = label ? devices.filter(d => String(d.label || "").trim().toLowerCase() === label) : devices;
  return matches.length === 1 ? matches[0] : undefined;
}

export function createPcWorkspaceProxy({
  pilot = null,
  mountsRoot = DEFAULT_MOUNTS_ROOT,
  deviceCacheTtlMs = 2500,
  pcApprovals = null,
  isSessionReadOnly = null,
} = {}) {
  /** @type {Map<string, object>} sha256(token) -> scope */
  const tokenScopes = new Map();
  /** @type {Map<string, string>} scopeKey -> rawToken */
  const scopeToToken = new Map();
  /** @type {Map<string, { at: number, devices: Array<object> }>} owner -> cached device list */
  const devicesCache = new Map();

  function hashToken(raw) {
    return crypto.createHash("sha256").update(String(raw || "")).digest("hex");
  }

  function mintToken({
    owner,
    sessionKey = "",
    purpose = "pc",
    bindingId = "",
    deviceId = "",
    deviceLabel = "",
    localPath = "",
    name = "",
    readOnly = false,
  } = {}) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) throw new Error("Invalid owner for PC token");
    const scope = {
      owner: ownerStr,
      purpose,
      sessionKey: String(sessionKey || "").trim(),
      bindingId: String(bindingId || "").trim(),
      deviceId: String(deviceId || "").trim(),
      deviceLabel: String(deviceLabel || "").trim(),
      localPath: String(localPath || "").trim(),
      name: String(name || "").trim(),
      readOnly: Boolean(readOnly),
    };
    const scopeKey = JSON.stringify([scope.purpose, scope.owner, scope.sessionKey, scope.bindingId, scope.deviceLabel, scope.deviceId]);
    const existingRaw = scopeToToken.get(scopeKey);
    if (existingRaw && tokenScopes.has(hashToken(existingRaw))) {
      tokenScopes.set(hashToken(existingRaw), scope);
      return existingRaw;
    }
    if (tokenScopes.size > 512) {
      const oldestKey = tokenScopes.keys().next().value;
      if (oldestKey) tokenScopes.delete(oldestKey);
    }
    const rawToken = crypto.randomBytes(32).toString("hex");
    tokenScopes.set(hashToken(rawToken), scope);
    scopeToToken.set(scopeKey, rawToken);
    return rawToken;
  }

  function verifyAuthHeader(authHeader) {
    const raw = String(authHeader || "").trim();
    const m = raw.match(/^Bearer\s+([a-f0-9]{64})$/i);
    if (!m) return null;
    return tokenScopes.get(hashToken(m[1])) || null;
  }

  function invalidateOwnerCache(owner) {
    devicesCache.delete(String(owner || ""));
  }

  async function listOwnerDevices(owner, { forceRefresh = false } = {}) {
    const ownerStr = String(owner || "");
    const now = Date.now();
    const cached = devicesCache.get(ownerStr);
    if (!forceRefresh && cached && now - cached.at < deviceCacheTtlMs) {
      return { ok: true, devices: cached.devices };
    }
    if (typeof pilot !== "function") {
      return { ok: false, error: "Amadeus relay unavailable", devices: [] };
    }
    try {
      const res = await withTimeout(pilot({ action: "devices", user: ownerStr }), 6000, "pilot devices");
      const list = Array.isArray(res?.devices) ? res.devices : [];
      devicesCache.set(ownerStr, { at: Date.now(), devices: list });
      return { ok: true, devices: list };
    } catch (err) {
      return { ok: false, error: `Amadeus relay unavailable: ${err?.message || err}`, devices: [] };
    }
  }

  async function resolveLiveWorkspace(scope, { forceRefresh = false, timeoutMs = 4500 } = {}) {
    if (!scope || !isValidOwner(scope.owner)) {
      return { ok: false, connected: false, error: "Invalid owner scope." };
    }
    const devRes = await listOwnerDevices(scope.owner, { forceRefresh });
    if (!devRes.ok) {
      return { ok: false, connected: false, error: devRes.error, onlineNames: [] };
    }
    const list = devRes.devices;
    const onlineNames = list.map((d) => d.label || d.id?.slice(0, 8)).filter(Boolean);
    if (!list.length) {
      return {
        ok: false,
        connected: false,
        wantedLabel: scope.deviceLabel || scope.name || "ПК",
        onlineNames: [],
        error: "No Amadeus desktop workspace is currently online for this user.",
      };
    }
    const dev = findOnlinePc(list, scope);
    if (!dev) {
      return {
        ok: false,
        connected: false,
        wantedLabel: scope.deviceLabel || scope.name || "ПК",
        onlineNames,
        error: "The selected PC is offline or ambiguous. Select a device in the workspace menu.",
      };
    }
    if (!dev?.id || !UUID_RE.test(dev.id)) {
      return { ok: false, connected: false, error: "Invalid device ID from relay.", onlineNames };
    }
    const devDir = path.join(mountsRoot, dev.id);
    const projectDir = path.join(devDir, "project");
    const sockPath = path.join(devDir, "powershell.sock");
    try {
      const rootReal = await withTimeout(
        (async () => {
          const st = await fsp.stat(projectDir);
          if (!st.isDirectory()) throw new Error("not a directory");
          return await fsp.realpath(projectDir);
        })(),
        timeoutMs,
        "PC mount check"
      );
      return {
        ok: true,
        connected: true,
        deviceId: dev.id,
        deviceLabel: dev.label || scope.deviceLabel || "ПК",
        folderName: dev.shares?.[0]?.name || scope.name || "project",
        localPath: scope.localPath || "",
        rootReal,
        sockPath,
        onlineNames,
      };
    } catch (err) {
      if (!forceRefresh) {
        invalidateOwnerCache(scope.owner);
        return resolveLiveWorkspace(scope, { forceRefresh: true, timeoutMs });
      }
      return {
        ok: false,
        connected: false,
        wantedLabel: dev.label || scope.deviceLabel || scope.name || "ПК",
        onlineNames,
        error: `Mounted project folder is not accessible right now (${err?.message || "timeout"}). Reconnect Amadeus on PC.`,
      };
    }
  }

  async function withResolvedWorkspace(scope, fn, { timeoutMs = 15_000 } = {}) {
    const ws = await resolveLiveWorkspace(scope, { timeoutMs: Math.min(timeoutMs, 5000) });
    if (!ws.ok) return { ok: false, connected: false, error: ws.error };
    try {
      return await withTimeout(fn(ws), timeoutMs, "PC workspace tool");
    } catch (err) {
      // If the mount dropped mid-call, refresh devices once and retry read-only/idempotent resolution error
      if (err?.code === "ENOTCONN" || err?.code === "ESTALE" || err?.code === "EIO" || err?.code === "ENOENT") {
        const ws2 = await resolveLiveWorkspace(scope, { forceRefresh: true, timeoutMs: 4500 });
        if (ws2.ok && ws2.deviceId !== ws.deviceId) {
          return await withTimeout(fn(ws2), timeoutMs, "PC workspace tool retry");
        }
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async function toolStatus(scope) {
    const ws = await resolveLiveWorkspace(scope, { forceRefresh: true, timeoutMs: 4500 });
    if (!ws.ok) return { ok: false, connected: false, error: ws.error };
    return {
      ok: true,
      connected: true,
      deviceLabel: ws.deviceLabel,
      folderName: ws.folderName,
      ...(ws.localPath ? { localPath: ws.localPath } : {}),
      note: "Use amadeus_list, amadeus_read, amadeus_edit, amadeus_write, amadeus_search, amadeus_exec to work inside this PC project folder.",
    };
  }

  async function toolList(scope, args = {}) {
    return withResolvedWorkspace(
      scope,
      async (ws) => {
        const target = await safeResolvePath(ws.rootReal, typeof args.path === "string" ? args.path : ".");
        const dirents = await fsp.readdir(target, { withFileTypes: true });
        dirents.sort((a, b) => {
          const ad = a.isDirectory() ? 0 : 1;
          const bd = b.isDirectory() ? 0 : 1;
          if (ad !== bd) return ad - bd;
          return a.name.localeCompare(b.name);
        });
        const entries = dirents.slice(0, MAX_LIST_ENTRIES).map((d) => ({
          name: d.name,
          type: d.isDirectory() ? "dir" : d.isFile() ? "file" : "other",
        }));
        return {
          ok: true,
          path: path.relative(ws.rootReal, target).replace(/\\/g, "/") || ".",
          entries,
          truncated: dirents.length > MAX_LIST_ENTRIES,
        };
      },
      { timeoutMs: 12_000 }
    );
  }

  async function toolRead(scope, args = {}) {
    if (typeof args.path !== "string" || !args.path.trim()) {
      return { ok: false, error: "Parameter 'path' is required." };
    }
    return withResolvedWorkspace(
      scope,
      async (ws) => {
        const target = await safeResolvePath(ws.rootReal, args.path);
        const buf = await fsp.readFile(target);
        const sliced = buf.subarray(0, MAX_READ_BYTES);
        const allLines = sliced.toString("utf8").split(/\r?\n/);
        const start = Math.max(1, Number(args.startLine || 1) || 1);
        const end = Math.min(
          allLines.length,
          Number(args.endLine || start + MAX_READ_LINES - 1) || start + MAX_READ_LINES - 1
        );
        const lines = allLines.slice(start - 1, end);
        return {
          ok: true,
          path: path.relative(ws.rootReal, target).replace(/\\/g, "/"),
          startLine: start,
          endLine: start + lines.length - 1,
          totalLines: allLines.length,
          truncated: buf.length > MAX_READ_BYTES || end < allLines.length,
          content: lines.join("\n"),
        };
      },
      { timeoutMs: 15_000 }
    );
  }

  async function toolEdit(scope, args = {}) {
    if (typeof args.path !== "string" || !args.path.trim()) {
      return { ok: false, error: "Parameter 'path' is required." };
    }
    const targetText =
      typeof args.target === "string"
        ? args.target
        : typeof args.old_string === "string"
          ? args.old_string
          : typeof args.oldText === "string"
            ? args.oldText
            : null;
    const replacement =
      typeof args.replacement === "string"
        ? args.replacement
        : typeof args.new_string === "string"
          ? args.new_string
          : typeof args.newText === "string"
            ? args.newText
            : null;
    if (targetText === null || !targetText.length) {
      return { ok: false, error: "Parameter 'target' must be a non-empty string." };
    }
    if (replacement === null) {
      return { ok: false, error: "Parameter 'replacement' must be a string." };
    }
    const replaceAll = Boolean(args.replaceAll);
    return withResolvedWorkspace(
      scope,
      async (ws) => {
        const target = await safeResolvePath(ws.rootReal, args.path);
        const raw = await fsp.readFile(target, "utf8");
        const firstIdx = raw.indexOf(targetText);
        if (firstIdx === -1) {
          return { ok: false, error: "Target text not found in file." };
        }
        let occurrences = 0;
        let pos = 0;
        while ((pos = raw.indexOf(targetText, pos)) !== -1) {
          occurrences++;
          pos += targetText.length;
        }
        if (occurrences > 1 && !replaceAll) {
          return {
            ok: false,
            error: `Target text matched ${occurrences} times. Provide more surrounding context or set replaceAll=true.`,
          };
        }
        const next = replaceAll ? raw.split(targetText).join(replacement) : raw.replace(targetText, () => replacement);
        if (Buffer.byteLength(next, "utf8") > MAX_WRITE_BYTES) {
          return { ok: false, error: `Resulting file exceeds ${MAX_WRITE_BYTES} bytes.` };
        }
        await fsp.writeFile(target, next, "utf8");
        return {
          ok: true,
          path: path.relative(ws.rootReal, target).replace(/\\/g, "/"),
          replacements: replaceAll ? occurrences : 1,
          bytes: Buffer.byteLength(next, "utf8"),
        };
      },
      { timeoutMs: 15_000 }
    );
  }

  async function toolWrite(scope, args = {}) {
    if (typeof args.path !== "string" || !args.path.trim()) {
      return { ok: false, error: "Parameter 'path' is required." };
    }
    if (String(args.mode || "").toLowerCase() === "replace") {
      return toolEdit(scope, args);
    }
    if (typeof args.content !== "string") {
      return { ok: false, error: "Parameter 'content' must be a string." };
    }
    if (Buffer.byteLength(args.content, "utf8") > MAX_WRITE_BYTES) {
      return { ok: false, error: `Content exceeds ${MAX_WRITE_BYTES} bytes.` };
    }
    return withResolvedWorkspace(
      scope,
      async (ws) => {
        const target = await safeResolvePath(ws.rootReal, args.path, { allowMissing: true });
        const snap = await readSmallUtf8Safe(target);
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.writeFile(target, args.content, "utf8");
        return {
          ok: true,
          path: path.relative(ws.rootReal, target).replace(/\\/g, "/"),
          bytes: Buffer.byteLength(args.content, "utf8"),
          existedBefore: snap.existed,
          ...(snap.existed && typeof snap.content === "string" && snap.content.length <= 64 * 1024
            ? { previousContent: snap.content }
            : {}),
        };
      },
      { timeoutMs: 15_000 }
    );
  }

  async function toolSearch(scope, args = {}) {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return { ok: false, error: "Parameter 'query' is required." };
    return withResolvedWorkspace(
      scope,
      async (ws) => {
        const startDir = await safeResolvePath(ws.rootReal, typeof args.path === "string" ? args.path : ".");
        const qLower = query.toLowerCase();
        const matches = [];
        let truncated = false;
        let filesScanned = 0;
        const deadline = Date.now() + 14_000;

        async function walk(dir, depth = 0) {
          if (depth > 8 || matches.length >= MAX_SEARCH_MATCHES || filesScanned >= MAX_SEARCH_FILES || Date.now() > deadline) {
            truncated = true;
            return;
          }
          let items;
          try {
            items = await fsp.readdir(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const item of items) {
            if (matches.length >= MAX_SEARCH_MATCHES || filesScanned >= MAX_SEARCH_FILES || Date.now() > deadline) {
              truncated = true;
              return;
            }
            if (item.isDirectory()) {
              if (!SKIP_DIRS.has(item.name)) await walk(path.join(dir, item.name), depth + 1);
              continue;
            }
            if (!item.isFile()) continue;
            const full = path.join(dir, item.name);
            const rel = path.relative(ws.rootReal, full).replace(/\\/g, "/");
            if (rel.toLowerCase().includes(qLower)) {
              matches.push({ path: rel, line: 0, text: "[filename match]" });
            }
            filesScanned++;
            let st;
            try {
              st = await fsp.stat(full);
            } catch {
              continue;
            }
            if (st.size === 0 || st.size > MAX_SEARCH_FILE_BYTES) continue;
            let buf;
            try {
              buf = await fsp.readFile(full);
            } catch {
              continue;
            }
            if (buf.subarray(0, 2048).includes(0)) continue;
            const lines = buf.toString("utf8").split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(qLower)) {
                matches.push({ path: rel, line: i + 1, text: lines[i].slice(0, 200) });
                if (matches.length >= MAX_SEARCH_MATCHES) {
                  truncated = true;
                  return;
                }
              }
            }
          }
        }
        await walk(startDir);
        return { ok: true, query, matches, truncated };
      },
      { timeoutMs: 18_000 }
    );
  }

  async function toolExec(scope, args = {}) {
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) return { ok: false, error: "Parameter 'command' is required." };
    if (Buffer.byteLength(command, "utf8") > MAX_EXEC_CMD_BYTES) {
      return { ok: false, error: `Command exceeds ${MAX_EXEC_CMD_BYTES} bytes.` };
    }
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 120_000) || 120_000, 1000), 132_000);
    const runExecOnce = (sockPath) =>
      new Promise((resolve) => {
        const conn = net.createConnection(sockPath);
        let raw = "";
        let settled = false;
        const finish = (obj) => {
          if (settled) return;
          settled = true;
          conn.destroy();
          resolve(obj);
        };
        const trimOut = (s) =>
          typeof s === "string" && s.length > MAX_EXEC_OUT_CHARS ? s.slice(0, MAX_EXEC_OUT_CHARS) + "\n...[truncated]" : s;
        conn.setTimeout(timeoutMs, () => finish({ ok: false, error: "Command timed out waiting for PC response." }));
        conn.on("error", (err) => finish({ ok: false, _sockErr: true, error: `Amadeus shell channel unavailable: ${err.message}` }));
        conn.on("connect", () => conn.write(JSON.stringify({ command }) + "\n"));
        conn.setEncoding("utf8");
        conn.on("data", (chunk) => {
          raw += chunk;
          const nl = raw.indexOf("\n");
          if (nl !== -1) {
            try {
              const parsed = JSON.parse(raw.slice(0, nl));
              finish({
                ok: !parsed.error && parsed.exitCode === 0,
                exitCode: parsed.exitCode,
                stdout: trimOut(parsed.stdout ?? ""),
                stderr: trimOut(parsed.stderr ?? ""),
                ...(parsed.error ? { error: parsed.error } : {}),
              });
            } catch (err) {
              finish({ ok: false, error: `Invalid response from PC shell: ${err.message}` });
            }
          }
        });
        conn.on("end", () => {
          if (!settled) finish({ ok: false, error: "Amadeus shell closed connection without a response." });
        });
      });

    const ws = await resolveLiveWorkspace(scope, { timeoutMs: 4500 });
    if (!ws.ok) return { ok: false, error: ws.error };
    const execute = device => pcApprovals
      ? pcApprovals.track(scope, device, command, () => runExecOnce(device.sockPath))
      : runExecOnce(device.sockPath);
    const first = await execute(ws);
    if (first._sockErr) {
      const ws2 = await resolveLiveWorkspace(scope, { forceRefresh: true, timeoutMs: 4500 });
      if (ws2.ok && ws2.sockPath !== ws.sockPath) {
        const second = await execute(ws2);
        delete second._sockErr;
        return second;
      }
      delete first._sockErr;
    }
    return first;
  }

  async function executeTool(scope, toolName, args = {}) {
    const clean = String(toolName || "").replace(/^mcp_(?:amadeus-pc|pc)_/i, "").replace(/^amadeus_/i, "");
    const readOnlyActive =
      Boolean(scope?.readOnly) ||
      Boolean(scope?.sessionKey && typeof isSessionReadOnly === "function" && isSessionReadOnly(scope.sessionKey));
    if (readOnlyActive && (clean === "edit" || clean === "write" || clean === "exec")) {
      return {
        ok: false,
        readOnlyBlocked: true,
        error: "Режим «только чтение» (read-only) включён для этого чата — изменение файлов и выполнение команд запрещены.",
      };
    }
    if (clean === "status") return toolStatus(scope);
    if (clean === "list") return toolList(scope, args);
    if (clean === "read") return toolRead(scope, args);
    if (clean === "edit") return toolEdit(scope, args);
    if (clean === "write") return toolWrite(scope, args);
    if (clean === "search") return toolSearch(scope, args);
    if (clean === "exec") return toolExec(scope, args);
    return { ok: false, error: `Unknown PC tool: ${toolName}` };
  }

  /**
   * Fast bounded startup probe for Hybrid PC mode:
   * Checks live PC status, reads top-level entries (~0.5s), and reads AGENTS.md / CLAUDE.md if present.
   * Never throws and never exceeds `timeoutMs`.
   */
  async function probeContext(scope, { timeoutMs = 3500 } = {}) {
    const started = Date.now();
    const remaining = () => Math.max(250, timeoutMs - (Date.now() - started));
    const ws = await resolveLiveWorkspace(scope, { timeoutMs: Math.min(2200, timeoutMs) });
    if (!ws.ok) {
      return {
        online: false,
        wantedLabel: ws.wantedLabel || scope?.deviceLabel || scope?.name || "ПК",
        onlineNames: ws.onlineNames || [],
        error: ws.error || "",
      };
    }
    const result = {
      online: true,
      deviceId: ws.deviceId,
      deviceLabel: ws.deviceLabel,
      folderName: ws.folderName,
      localPath: scope?.localPath || ws.localPath || "",
      entries: [],
      docs: [],
      timedOut: false,
    };
    try {
      const dirents = await withTimeout(fsp.readdir(ws.rootReal, { withFileTypes: true }), remaining(), "root list");
      dirents.sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1;
        const bd = b.isDirectory() ? 0 : 1;
        if (ad !== bd) return ad - bd;
        return a.name.localeCompare(b.name);
      });
      result.entries = dirents.slice(0, 40).map((d) => (d.isDirectory() ? `${d.name}/` : d.name));

      const docNames = [];
      for (const candidate of ["AGENTS.md", "CLAUDE.md"]) {
        if (dirents.some((d) => d.isFile() && d.name === candidate)) docNames.push(candidate);
      }
      if (docNames.length && remaining() >= 400) {
        const loaded = await withTimeout(
          Promise.all(
            docNames.map(async (name) => {
              try {
                const raw = await fsp.readFile(path.join(ws.rootReal, name), "utf8");
                const trimmed = raw.trim();
                if (!trimmed) return null;
                return {
                  name,
                  text:
                      trimmed.length > MAX_CONTEXT_DOC_CHARS
                        ? trimmed.slice(0, MAX_CONTEXT_DOC_CHARS) + "\n...[обрезано, полная версия через pc:read]"
                        : trimmed,
                };
              } catch {
                return null;
              }
            })
          ),
          remaining(),
          "context docs"
        ).catch(() => []);
        result.docs = loaded.filter(Boolean);
      }
    } catch {
      result.timedOut = true;
    }
    return result;
  }

  async function listConnectedWorkspaces(owner, { forceRefresh = false, timeoutMs = 3500 } = {}) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) return [];
    const devRes = await listOwnerDevices(ownerStr, { forceRefresh });
    if (!devRes.ok || !Array.isArray(devRes.devices) || !devRes.devices.length) return [];
    const out = [];
    for (const dev of devRes.devices) {
      if (!dev?.id || !UUID_RE.test(dev.id)) continue;
      const projectDir = path.join(mountsRoot, dev.id, "project");
      try {
        const rootReal = await withTimeout(
          (async () => {
            const st = await fsp.stat(projectDir);
            if (!st.isDirectory()) throw new Error("not a dir");
            return await fsp.realpath(projectDir);
          })(),
          timeoutMs,
          "PC mount check"
        );
        out.push({
          deviceId: dev.id,
          bindingId: String(dev.binding || ""),
          label: String(dev.label || dev.id.slice(0, 8)),
          folderName: String(dev.shares?.[0]?.name || "project"),
          rootReal,
        });
      } catch {}
    }
    return out;
  }

  function extractRelativePcCandidates(rawPath, ws, sessionWorkspace = null) {
    let clean = String(rawPath || "").trim();
    if (!clean) return [];
    clean = clean.replace(/^file:\/\/\/(?=[A-Za-z]:)/i, "");
    clean = clean.replace(/^file:\/\//i, "");
    clean = clean.replace(/#.*$/, "");
    try {
      clean = decodeURIComponent(clean);
    } catch {}
    clean = clean.replace(/^\/+(?=[A-Za-z]:[\\/])/, "");
    clean = clean.replace(/\\/g, "/").trim();
    if (!clean) return [];

    const cands = [];
    const add = (r) => {
      const s = String(r || "").replace(/^\/+/, "").trim();
      if (s && !cands.includes(s)) cands.push(s);
    };

    // 1. Direct mount path: /run/amadeus-workspaces/<id>/project/...
    const mountPrefix = `/run/amadeus-workspaces/${ws.deviceId}/project/`;
    if (clean.toLowerCase().startsWith(mountPrefix.toLowerCase())) {
      add(clean.slice(mountPrefix.length));
    }
    const rootPrefix = ws.rootReal.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
    if (clean.startsWith(rootPrefix)) {
      add(clean.slice(rootPrefix.length));
    }

    // 2. Match against session's bound Windows/macOS localPath prefix
    const wsLocal = String(sessionWorkspace?.localPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (wsLocal && clean.toLowerCase().startsWith(wsLocal.toLowerCase() + "/")) {
      add(clean.slice(wsLocal.length + 1));
    }

    // 3. Match by mounted share folder name segment (resilient even if Windows username/drive differs slightly)
    const folderName = String(ws.folderName || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (folderName) {
      const lowClean = clean.toLowerCase();
      const needle = `/${folderName.toLowerCase()}/`;
      const idx = lowClean.lastIndexOf(needle);
      if (idx >= 0) {
        add(clean.slice(idx + needle.length));
      } else if (lowClean.startsWith(folderName.toLowerCase() + "/")) {
        add(clean.slice(folderName.length + 1));
      }
    }

    // 4. Already a clean relative path
    if (!path.isAbsolute(clean) && !/^[A-Za-z]:/.test(clean)) {
      add(clean);
    }

    return cands;
  }

  async function resolveOwnerPcFile(owner, rawPath, { sessionWorkspace = null, deviceId = "", forceRefresh = false } = {}) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr) || !rawPath || typeof rawPath !== "string") return null;
    let workspaces = await listConnectedWorkspaces(ownerStr, { forceRefresh });
    if (!workspaces.length && !forceRefresh) {
      workspaces = await listConnectedWorkspaces(ownerStr, { forceRefresh: true });
    }
    if (!workspaces.length) return null;

    // Order workspaces: exact deviceId first, then session binding/label, then remaining online devices
    const ordered = [...workspaces].sort((a, b) => {
      const score = (w) => {
        let s = 0;
        if (deviceId && w.deviceId === deviceId) s += 100;
        if (sessionWorkspace?.bindingId && w.bindingId === sessionWorkspace.bindingId) s += 50;
        if (sessionWorkspace?.deviceLabel && w.label.toLowerCase() === String(sessionWorkspace.deviceLabel).toLowerCase()) s += 30;
        if (sessionWorkspace?.deviceId && w.deviceId === sessionWorkspace.deviceId) s += 20;
        return s;
      };
      return score(b) - score(a);
    });

    const filtered = deviceId ? ordered.filter((w) => w.deviceId === deviceId) : ordered;
    for (const ws of filtered) {
      const relCandidates = extractRelativePcCandidates(rawPath, ws, sessionWorkspace);
      for (const rel of relCandidates) {
        if (BLOCKED_PC_SEGMENT_RE.test(rel) || BLOCKED_PC_BASENAME_RE.test(path.basename(rel))) continue;
        try {
          const absPath = await safeResolvePath(ws.rootReal, rel, { allowMissing: false });
          const relNorm = path.relative(ws.rootReal, absPath).replace(/\\/g, "/");
          if (BLOCKED_PC_SEGMENT_RE.test(relNorm) || BLOCKED_PC_BASENAME_RE.test(path.basename(absPath))) continue;
          const st = await withTimeout(fsp.stat(absPath), 4000, "PC stat");
          if (!st.isFile()) continue;
          const name = path.basename(absPath);
          const mime = guessMime(name);
          const kind = guessMediaKind(name, mime);
          const wsLocal = String(sessionWorkspace?.localPath || "").replace(/[\\/]+$/, "");
          const localPath = wsLocal
            ? `${wsLocal}${wsLocal.includes("\\") ? "\\" : "/"}${relNorm.replace(/\//g, wsLocal.includes("\\") ? "\\" : "/")}`
            : relNorm;
          return {
            absPath,
            relPath: relNorm,
            dirRel: path.dirname(relNorm) === "." ? "." : path.dirname(relNorm).replace(/\\/g, "/"),
            name,
            size: st.size,
            mtime: st.mtimeMs || 0,
            mime,
            kind,
            deviceId: ws.deviceId,
            deviceLabel: ws.label,
            folderName: ws.folderName,
            localPath,
          };
        } catch {}
      }
    }
    return null;
  }

  async function listOwnerPcDirectory(owner, deviceId, relPath = ".", { forceRefresh = false } = {}) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) {
      throw Object.assign(new Error("Invalid owner"), { status: 400 });
    }
    let workspaces = await listConnectedWorkspaces(ownerStr, { forceRefresh });
    let ws = workspaces.find((w) => w.deviceId === deviceId);
    if (!ws && !forceRefresh) {
      workspaces = await listConnectedWorkspaces(ownerStr, { forceRefresh: true });
      ws = workspaces.find((w) => w.deviceId === deviceId);
    }
    if (!ws) {
      throw Object.assign(new Error("Устройство ПК не подключено или недоступно"), { status: 404 });
    }
    const cleanRel = typeof relPath === "string" && relPath.trim() ? relPath.replace(/\\/g, "/").replace(/^\/+/, "") : ".";
    const targetDir = await safeResolvePath(ws.rootReal, cleanRel, { allowMissing: false });
    const resolvedRel = path.relative(ws.rootReal, targetDir).replace(/\\/g, "/") || ".";
    const dirents = await withTimeout(fsp.readdir(targetDir, { withFileTypes: true }), 8000, "PC readdir");

    const dirs = [];
    const files = [];
    for (const d of dirents.slice(0, 400)) {
      if (!d.name || d.name === "." || d.name === "..") continue;
      const childRel = resolvedRel === "." ? d.name : `${resolvedRel}/${d.name}`;
      if (BLOCKED_PC_SEGMENT_RE.test(childRel)) continue;
      if (d.isDirectory()) {
        dirs.push({
          type: "dir",
          source: "pc",
          deviceId: ws.deviceId,
          deviceLabel: ws.label,
          folderName: ws.folderName,
          name: d.name,
          relPath: childRel,
          size: 0,
          fileCount: 0,
          mtime: 0,
        });
      } else if (d.isFile()) {
        if (BLOCKED_PC_BASENAME_RE.test(d.name)) continue;
        const full = path.join(targetDir, d.name);
        const st = await withTimeout(fsp.stat(full), 2500, "PC file stat").catch(() => null);
        const mime = guessMime(d.name);
        const kind = guessMediaKind(d.name, mime);
        const q = `deviceId=${encodeURIComponent(ws.deviceId)}&path=${encodeURIComponent(childRel)}`;
        files.push({
          type: "file",
          source: "pc",
          deviceId: ws.deviceId,
          deviceLabel: ws.label,
          folderName: ws.folderName,
          name: d.name,
          relPath: childRel,
          dirRel: resolvedRel,
          localPath: childRel,
          size: st?.size || 0,
          mime,
          kind,
          mtime: st?.mtimeMs || 0,
          url: `/app/api/pc-file?${q}`,
          downloadUrl: `/app/api/pc-file?${q}&download=1`,
        });
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || a.name.localeCompare(b.name));

    const parentRel =
      resolvedRel === "."
        ? null
        : path.dirname(resolvedRel) === "."
          ? "."
          : path.dirname(resolvedRel).replace(/\\/g, "/");
    return {
      root: `pc:${ws.deviceId}`,
      source: "pc",
      deviceId: ws.deviceId,
      deviceLabel: ws.label,
      folderName: ws.folderName,
      currentRel: resolvedRel,
      parentRel,
      dirs,
      files,
    };
  }

  return {
    mintToken,
    verifyAuthHeader,
    invalidateOwnerCache,
    listConnectedWorkspaces,
    resolveOwnerPcFile,
    listOwnerPcDirectory,
    resolveLiveWorkspace,
    executeTool,
    probeContext,
  };
}
