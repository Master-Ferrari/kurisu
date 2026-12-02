import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";

export const DEFAULT_MOUNTS_ROOT = "/run/amadeus-workspaces";
export const DEFAULT_CHAT_STATE_PATH = "/home/nv1c56f5f39540/.local/share/amadeus-chat-api/state.json";
export const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const OWNER_ID_RE = /^[1-9]\d{0,18}$/;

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
]);

const MAX_READ_BYTES = 64 * 1024;
const MAX_READ_LINES = 400;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_SEARCH_MATCHES = 50;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_EXEC_CMD_BYTES = 4096;
const MAX_EXEC_OUT_CHARS = 32 * 1024;

export function readSessionStateMeta(sessionKey, statePath = DEFAULT_CHAT_STATE_PATH) {
  if (typeof sessionKey !== "string" || !sessionKey || !statePath) return null;
  try {
    const parsed = JSON.parse(fsSync.readFileSync(statePath, "utf8"));
    return parsed?.sessions?.[sessionKey] || null;
  } catch {
    return null;
  }
}

/**
 * Extract the authenticated Telegram user ID strictly from OpenClaw's trusted sessionKey
 * (or from Amadeus Chat API's trusted state.json for natively forked sessions).
 */
export function resolveOwnerFromSessionKey(sessionKey, statePath = DEFAULT_CHAT_STATE_PATH) {
  if (typeof sessionKey !== "string" || !sessionKey) return null;
  const m = sessionKey.match(/^agent:[^:]+:(?:telegram|amadeus):direct:([1-9]\d{0,18})(?::|$)/);
  if (m) return m[1];
  const meta = readSessionStateMeta(sessionKey, statePath);
  if (meta && typeof meta.owner === "string" && OWNER_ID_RE.test(meta.owner)) {
    return meta.owner;
  }
  return null;
}

/**
 * Extract Telegram DM chatId and optional threadId strictly from OpenClaw's trusted sessionKey.
 */
export function resolveTelegramTargetFromSessionKey(sessionKey) {
  if (typeof sessionKey !== "string" || !sessionKey) return null;
  const m = sessionKey.match(
    /^agent:[^:]+:telegram:direct:([1-9]\d{0,18})(?::thread:[1-9]\d{0,18}:(\d+))?$/
  );
  if (!m) return null;
  return {
    owner: m[1],
    chatId: m[1],
    threadId: m[2] ? Number(m[2]) : undefined,
  };
}

export const AMADEUS_PLATFORM_BUTTONS = [
  [
    { text: "Mac", callback_data: "amadeus:mac" },
    { text: "Windows", callback_data: "amadeus:win" },
  ],
  [
    { text: "Android", callback_data: "amadeus:android" },
    { text: "iOS", callback_data: "amadeus:ios" },
  ],
];

export const AMADEUS_MAC_ARCH_BUTTONS = [
  [
    { text: "Apple Silicon", callback_data: "amadeus:arm64" },
    { text: "Intel", callback_data: "amadeus:intel" },
  ],
];

export async function amadeusSendInstaller(sessionKey, botToken, deps = {}) {
  const target = resolveTelegramTargetFromSessionKey(sessionKey);
  if (!target) {
    return {
      ok: false,
      error: "Installer card can only be sent inside a direct Telegram conversation.",
    };
  }
  if (typeof botToken !== "string" || !botToken) {
    return { ok: false, error: "Telegram bot token unavailable." };
  }

  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const body = {
    chat_id: target.chatId,
    text: "Выбери версию Amadeus:",
    reply_markup: { inline_keyboard: AMADEUS_PLATFORM_BUTTONS },
  };
  if (target.threadId) {
    body.message_thread_id = target.threadId;
  }

  const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    return { ok: false, error: `Telegram sendMessage failed (${res.status}).` };
  }
  return {
    ok: true,
    sent: true,
    messageId: data.result?.message_id,
    note: "Installer selection card with Mac/Windows/Android buttons has been sent directly to the chat. Do not duplicate it or attach extra images.",
  };
}

export function defaultPilotCall(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn("sudo", ["-n", "/opt/kurisu-connect/pilot-files"], {
      timeout: 10000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.stdin.on("error", () => {});
    child.once("close", (code) => {
      if (code !== 0) {
        return reject(new Error(`pilot-files exited with ${code}: ${stderr.trim() || stdout.trim()}`));
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        reject(new Error(`Invalid JSON from pilot-files: ${err.message}`));
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

function isInsideRoot(rootReal, targetPath) {
  const rel = path.relative(rootReal, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve a user-supplied relative path safely inside rootReal, blocking traversal and symlink escapes.
 */
export async function safeResolvePath(rootReal, relPath = ".", { allowMissing = false } = {}) {
  if (typeof relPath !== "string") throw new Error("Path must be a string");
  const normalizedInput = relPath.trim() === "" ? "." : relPath.replace(/\\/g, "/");
  if (normalizedInput.includes("\0")) throw new Error("Invalid null byte in path");
  if (path.isAbsolute(normalizedInput) || /^[A-Za-z]:/.test(normalizedInput)) {
    throw new Error("Absolute paths are not allowed; use paths relative to the mounted project root");
  }

  const candidate = path.resolve(rootReal, normalizedInput);
  if (!isInsideRoot(rootReal, candidate)) {
    throw new Error("Path escapes the mounted Amadeus project root");
  }

  try {
    const realTarget = await fs.realpath(candidate);
    if (!isInsideRoot(rootReal, realTarget)) {
      throw new Error("Symlink target escapes the mounted Amadeus project root");
    }
    return realTarget;
  } catch (err) {
    if (!allowMissing || err?.code !== "ENOENT") throw err;
    // Walk upwards until an existing ancestor is found and verify its realpath is inside rootReal
    let probe = path.dirname(candidate);
    const missingParts = [path.basename(candidate)];
    while (true) {
      try {
        const realParent = await fs.realpath(probe);
        if (!isInsideRoot(rootReal, realParent)) {
          throw new Error("Parent directory escapes the mounted Amadeus project root");
        }
        return path.join(realParent, ...missingParts.reverse());
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
        const next = path.dirname(probe);
        if (next === probe) throw new Error("Cannot resolve parent directory");
        missingParts.push(path.basename(probe));
        probe = next;
      }
    }
  }
}

export async function resolveActiveWorkspace(sessionKey, deps = {}) {
  const owner = resolveOwnerFromSessionKey(sessionKey, deps.statePath);
  if (!owner || !OWNER_ID_RE.test(owner)) {
    return {
      ok: false,
      error: "Amadeus workspace is only available in an authorized direct user conversation.",
    };
  }

  const pilotCall = deps.pilotCall ?? defaultPilotCall;
  const mountsRoot = deps.mountsRoot ?? DEFAULT_MOUNTS_ROOT;

  let devicesRes;
  try {
    devicesRes = await pilotCall({ action: "devices", user: owner });
  } catch (err) {
    return { ok: false, owner, error: `Amadeus relay unavailable: ${err.message}` };
  }

  const list = Array.isArray(devicesRes?.devices) ? devicesRes.devices : [];
  if (list.length === 0) {
    return {
      ok: false,
      owner,
      connected: false,
      error: "No Amadeus desktop workspace is currently connected for this user. Ask the user to open Amadeus and choose a folder, or offer the Amadeus installer card.",
    };
  }

  // Respect explicit per-chat device binding (allows using Device A's workspace from Device B / Web!)
  const chatMeta = readSessionStateMeta(sessionKey, deps.statePath);
  const wsMeta = chatMeta?.workspace;
  let dev = null;
  if (wsMeta?.mode === "pc" && (wsMeta.bindingId || wsMeta.deviceLabel || wsMeta.deviceId)) {
    dev =
      (wsMeta.bindingId && list.find((d) => d.binding && d.binding === wsMeta.bindingId)) ||
      (wsMeta.deviceLabel && list.find((d) => d.label && d.label.toLowerCase() === String(wsMeta.deviceLabel).toLowerCase())) ||
      (wsMeta.deviceId && list.find((d) => d.id === wsMeta.deviceId)) ||
      null;
    if (!dev) {
      const onlineNames = list.map((d) => d.label || d.shares?.[0]?.name || d.id.slice(0, 8)).join(", ");
      const wantedName = wsMeta.deviceLabel || wsMeta.name || "выбранное устройство";
      return {
        ok: false,
        owner,
        connected: false,
        error: `Устройство «${wantedName}», привязанное к этому чату, сейчас не в сети. Онлайн: ${onlineNames}. Выбери другое устройство в «Среда работы и исполнения» или открой Amadeus на «${wantedName}».`,
      };
    }
  } else {
    dev = list[0];
  }
  if (!dev?.id || !UUID_RE.test(dev.id)) {
    return { ok: false, owner, error: "Invalid device ID returned by Amadeus relay." };
  }

  const devDir = path.join(mountsRoot, dev.id);
  const projectDir = path.join(devDir, "project");
  const sockPath = path.join(devDir, "powershell.sock");

  try {
    const st = await fs.stat(projectDir);
    if (!st.isDirectory()) throw new Error("not a directory");
    const rootReal = await fs.realpath(projectDir);
    const folderName = dev.shares?.[0]?.name ?? "project";
    return {
      ok: true,
      owner,
      connected: true,
      deviceId: dev.id,
      bindingId: dev.binding || "",
      deviceLabel: dev.label || "",
      folderName,
      rootReal,
      sockPath,
    };
  } catch {
    return {
      ok: false,
      owner,
      connected: false,
      error: "Amadeus device is listed, but its mounted project folder is not accessible right now. Ask the user to reconnect Amadeus.",
    };
  }
}

export async function amadeusStatus(sessionKey, deps = {}) {
  const owner = resolveOwnerFromSessionKey(sessionKey, deps.statePath);
  if (!owner) {
    return { connected: false, error: "Not in a direct user conversation." };
  }
  const chatMeta = readSessionStateMeta(sessionKey, deps.statePath);
  const chatWorkspace = chatMeta?.workspace || null;
  const pilotCall = deps.pilotCall ?? defaultPilotCall;
  const ws = await resolveActiveWorkspace(sessionKey, deps);
  let bindings = [];
  try {
    const b = await pilotCall({ action: "bindings", user: owner });
    if (Array.isArray(b?.bindings)) {
      bindings = b.bindings.map((x) => ({ label: x.label || "PC" }));
    }
  } catch {
    // non-fatal
  }

  if (!ws.ok) {
    return {
      connected: false,
      pairedDevices: bindings,
      ...(chatWorkspace ? { chatWorkspace } : {}),
      hint: "User's PC is not currently connected. Report this status clearly in plain text. Only call amadeus_send_installer if the user explicitly asks to download or install Amadeus.",
    };
  }
  return {
    connected: true,
    folderName: ws.folderName,
    deviceShortId: ws.deviceId.slice(0, 8),
    pairedDevices: bindings,
    ...(chatWorkspace ? { chatWorkspace } : {}),
    shellNote: "Use amadeus_exec for commands (PowerShell on Windows, zsh on macOS; ask user OS if unsure).",
  };
}

export async function amadeusList(sessionKey, params = {}, deps = {}) {
  const ws = await resolveActiveWorkspace(sessionKey, deps);
  if (!ws.ok) return { ok: false, error: ws.error };

  const relPath = typeof params.path === "string" ? params.path : ".";
  const maxDepth = Math.min(Math.max(Number(params.depth ?? 2) || 2, 1), 5);
  const startDir = await safeResolvePath(ws.rootReal, relPath);

  const entries = [];
  let truncated = false;

  async function walk(dir, depth) {
    if (entries.length >= MAX_LIST_ENTRIES) {
      truncated = true;
      return;
    }
    let items;
    try {
      items = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const item of items) {
      if (entries.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        return;
      }
      if (item.isDirectory() && SKIP_DIRS.has(item.name)) continue;
      const full = path.join(dir, item.name);
      const rel = path.relative(ws.rootReal, full).replace(/\\/g, "/");
      entries.push(item.isDirectory() ? `${rel}/` : rel);
      if (item.isDirectory() && depth < maxDepth) {
        await walk(full, depth + 1);
      }
    }
  }

  await walk(startDir, 1);
  return {
    ok: true,
    folderName: ws.folderName,
    base: path.relative(ws.rootReal, startDir).replace(/\\/g, "/") || ".",
    entries,
    truncated,
  };
}

export async function amadeusRead(sessionKey, params = {}, deps = {}) {
  const ws = await resolveActiveWorkspace(sessionKey, deps);
  if (!ws.ok) return { ok: false, error: ws.error };
  if (typeof params.path !== "string" || !params.path.trim()) {
    return { ok: false, error: "Parameter 'path' is required." };
  }

  const target = await safeResolvePath(ws.rootReal, params.path);
  const st = await fs.stat(target);
  if (!st.isFile()) return { ok: false, error: "Target is not a regular file." };
  if (st.size > 4 * 1024 * 1024) {
    return { ok: false, error: `File is too large (${st.size} bytes).` };
  }

  const buf = await fs.readFile(target);
  // Reject obvious binary files (null byte in first 4 KB)
  if (buf.subarray(0, 4096).includes(0)) {
    return { ok: false, error: "File appears to be binary, not UTF-8 text." };
  }

  const allLines = buf.toString("utf8").split(/\r?\n/);
  const totalLines = allLines.length;
  const startLine = Math.max(1, Math.floor(Number(params.startLine ?? 1) || 1));
  const requestedEnd = params.endLine ? Math.floor(Number(params.endLine)) : startLine + MAX_READ_LINES - 1;
  const endLine = Math.min(totalLines, Math.max(startLine, Math.min(requestedEnd, startLine + MAX_READ_LINES - 1)));

  let slice = allLines.slice(startLine - 1, endLine).join("\n");
  let truncatedByBytes = false;
  if (Buffer.byteLength(slice, "utf8") > MAX_READ_BYTES) {
    slice = Buffer.from(slice, "utf8").subarray(0, MAX_READ_BYTES).toString("utf8");
    truncatedByBytes = true;
  }

  return {
    ok: true,
    path: path.relative(ws.rootReal, target).replace(/\\/g, "/"),
    startLine,
    endLine,
    totalLines,
    truncated: endLine < totalLines || truncatedByBytes,
    content: slice,
  };
}

export async function amadeusWrite(sessionKey, params = {}, deps = {}) {
  const ws = await resolveActiveWorkspace(sessionKey, deps);
  if (!ws.ok) return { ok: false, error: ws.error };
  if (typeof params.path !== "string" || !params.path.trim()) {
    return { ok: false, error: "Parameter 'path' is required." };
  }

  const mode = params.mode ?? "write";
  if (mode === "replace") {
    if (typeof params.target !== "string" || params.target.length === 0) {
      return { ok: false, error: "mode='replace' requires non-empty 'target'." };
    }
    if (typeof params.replacement !== "string") {
      return { ok: false, error: "mode='replace' requires string 'replacement'." };
    }
    const targetPath = await safeResolvePath(ws.rootReal, params.path);
    const current = await fs.readFile(targetPath, "utf8");
    if (!current.includes(params.target)) {
      return { ok: false, error: "Target snippet was not found in file." };
    }
    const occurrences = current.split(params.target).length - 1;
    if (occurrences > 1 && !params.replaceAll) {
      return {
        ok: false,
        error: `Target snippet matched ${occurrences} times. Provide more surrounding context or set replaceAll=true.`,
      };
    }
    const updated = params.replaceAll
      ? current.split(params.target).join(params.replacement)
      : current.replace(params.target, params.replacement);
    if (Buffer.byteLength(updated, "utf8") > MAX_WRITE_BYTES) {
      return { ok: false, error: "Resulting file exceeds maximum allowed write size (512 KB)." };
    }
    await fs.writeFile(targetPath, updated, "utf8");
    return {
      ok: true,
      mode: "replace",
      path: path.relative(ws.rootReal, targetPath).replace(/\\/g, "/"),
      replacements: params.replaceAll ? occurrences : 1,
      bytes: Buffer.byteLength(updated, "utf8"),
    };
  }

  if (mode === "write") {
    if (typeof params.content !== "string") {
      return { ok: false, error: "mode='write' requires string 'content'." };
    }
    const byteLen = Buffer.byteLength(params.content, "utf8");
    if (byteLen > MAX_WRITE_BYTES) {
      return { ok: false, error: `Content exceeds maximum write size (${MAX_WRITE_BYTES} bytes).` };
    }
    const targetPath = await safeResolvePath(ws.rootReal, params.path, { allowMissing: true });
    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, params.content, "utf8");
    return {
      ok: true,
      mode: "write",
      path: path.relative(ws.rootReal, targetPath).replace(/\\/g, "/"),
      bytes: byteLen,
    };
  }

  return { ok: false, error: `Unknown mode '${mode}'. Use 'write' or 'replace'.` };
}

export async function amadeusSearch(sessionKey, params = {}, deps = {}) {
  const ws = await resolveActiveWorkspace(sessionKey, deps);
  if (!ws.ok) return { ok: false, error: ws.error };
  if (typeof params.query !== "string" || !params.query.trim()) {
    return { ok: false, error: "Parameter 'query' is required." };
  }

  const query = params.query;
  const queryLower = query.toLowerCase();
  const relPath = typeof params.path === "string" ? params.path : ".";
  const startDir = await safeResolvePath(ws.rootReal, relPath);
  const matches = [];
  let truncated = false;

  async function walk(dir) {
    if (matches.length >= MAX_SEARCH_MATCHES) {
      truncated = true;
      return;
    }
    let items;
    try {
      items = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (matches.length >= MAX_SEARCH_MATCHES) {
        truncated = true;
        return;
      }
      if (item.isDirectory()) {
        if (SKIP_DIRS.has(item.name)) continue;
        await walk(path.join(dir, item.name));
        continue;
      }
      if (!item.isFile()) continue;
      const full = path.join(dir, item.name);
      const rel = path.relative(ws.rootReal, full).replace(/\\/g, "/");
      if (rel.toLowerCase().includes(queryLower)) {
        matches.push({ path: rel, line: 0, text: "[filename match]" });
        if (matches.length >= MAX_SEARCH_MATCHES) {
          truncated = true;
          return;
        }
      }
      let st;
      try {
        st = await fs.stat(full);
      } catch {
        continue;
      }
      if (st.size === 0 || st.size > MAX_SEARCH_FILE_BYTES) continue;
      let buf;
      try {
        buf = await fs.readFile(full);
      } catch {
        continue;
      }
      if (buf.subarray(0, 2048).includes(0)) continue;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(queryLower)) {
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
  return {
    ok: true,
    query,
    matches,
    truncated,
  };
}

export async function amadeusExec(sessionKey, params = {}, deps = {}) {
  const ws = await resolveActiveWorkspace(sessionKey, deps);
  if (!ws.ok) return { ok: false, error: ws.error };

  const command = params.command;
  if (typeof command !== "string" || command.trim().length === 0) {
    return { ok: false, error: "Parameter 'command' is required." };
  }
  if (Buffer.byteLength(command, "utf8") > MAX_EXEC_CMD_BYTES) {
    return { ok: false, error: `Command exceeds ${MAX_EXEC_CMD_BYTES} bytes.` };
  }

  const timeoutMs = Math.min(Math.max(Number(params.timeoutMs ?? 130000) || 130000, 1000), 132000);

  return new Promise((resolve) => {
    const conn = net.createConnection(ws.sockPath);
    let raw = "";
    let settled = false;
    const finish = (obj) => {
      if (settled) return;
      settled = true;
      conn.destroy();
      resolve(obj);
    };

    conn.setTimeout(timeoutMs, () => finish({ ok: false, error: "Command timed out waiting for PC response." }));
    conn.on("error", (err) => finish({ ok: false, error: `Amadeus shell channel unavailable: ${err.message}` }));
    conn.on("connect", () => {
      conn.write(JSON.stringify({ command }) + "\n");
    });
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      raw += chunk;
      const nl = raw.indexOf("\n");
      if (nl !== -1) {
        const line = raw.slice(0, nl);
        try {
          const parsed = JSON.parse(line);
          const trimOut = (s) =>
            typeof s === "string" && s.length > MAX_EXEC_OUT_CHARS
              ? s.slice(0, MAX_EXEC_OUT_CHARS) + "\n...[truncated]"
              : s;
          finish({
            ok: !parsed.error && parsed.exitCode === 0,
            exitCode: parsed.exitCode,
            stdout: trimOut(parsed.stdout ?? ""),
            stderr: trimOut(parsed.stderr ?? ""),
            ...(parsed.error ? { error: parsed.error } : {}),
          });
        } catch (err) {
          finish({ ok: false, error: `Invalid response from Amadeus shell: ${err.message}` });
        }
      }
    });
    conn.on("end", () => {
      if (!settled) {
        if (raw.trim()) {
          try {
            const parsed = JSON.parse(raw.trim());
            finish({
              ok: !parsed.error && parsed.exitCode === 0,
              exitCode: parsed.exitCode,
              stdout: parsed.stdout ?? "",
              stderr: parsed.stderr ?? "",
              ...(parsed.error ? { error: parsed.error } : {}),
            });
            return;
          } catch {
            // fall through
          }
        }
        finish({ ok: false, error: "Amadeus shell closed connection without a response." });
      }
    });
  });
}
