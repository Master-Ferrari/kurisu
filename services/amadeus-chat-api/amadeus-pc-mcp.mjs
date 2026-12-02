#!/usr/bin/env node
/**
 * Minimal zero-dependency stdio MCP server exposing Amadeus PC workspace tools
 * (`amadeus_status`, `amadeus_list`, `amadeus_read`, `amadeus_write`, `amadeus_search`, `amadeus_exec`)
 * to AGY ACP sessions bound to a user's PC (`workspace.mode === "pc"`).
 *
 * Strictly scoped to the authenticated owner passed via environment variables.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";

const OWNER = String(process.env.AMADEUS_OWNER || "").trim();
const BINDING_ID = String(process.env.AMADEUS_BINDING_ID || "").trim();
const DEVICE_ID = String(process.env.AMADEUS_DEVICE_ID || "").trim();
const DEVICE_LABEL = String(process.env.AMADEUS_DEVICE_LABEL || "").trim();
const DIRECT_MOUNT_DIR = String(process.env.AMADEUS_MOUNT_DIR || "").trim();
const DIRECT_SOCK_PATH = String(process.env.AMADEUS_SOCK_PATH || "").trim();
const MOUNTS_ROOT = String(process.env.AMADEUS_MOUNTS_ROOT || "/run/amadeus-workspaces").trim();
const PILOT_BIN = String(process.env.AMADEUS_PILOT_BIN || "/opt/kurisu-connect/pilot-files").trim();

const OWNER_ID_RE = /^[1-9]\d{0,18}$/;
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SKIP_DIRS = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".next", "dist", "build", "target", ".cache"]);
const MAX_READ_BYTES = 64 * 1024;
const MAX_READ_LINES = 400;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_SEARCH_MATCHES = 50;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_EXEC_CMD_BYTES = 4096;
const MAX_EXEC_OUT_CHARS = 32 * 1024;

function pilotCall(payload) {
  return new Promise((resolve, reject) => {
    const child = spawn("sudo", ["-n", PILOT_BIN], {
      timeout: 10000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => { stdout += c; });
    child.stderr.setEncoding("utf8").on("data", (c) => { stderr += c; });
    child.once("error", reject);
    child.stdin.on("error", () => {});
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(`pilot-files exited ${code}: ${stderr.trim() || stdout.trim()}`));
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
    const realTarget = await fs.realpath(candidate);
    if (!isInsideRoot(rootReal, realTarget)) throw new Error("Symlink escapes mounted project root");
    return realTarget;
  } catch (err) {
    if (!allowMissing || err?.code !== "ENOENT") throw err;
    let probe = path.dirname(candidate);
    const missing = [path.basename(candidate)];
    while (true) {
      try {
        const realParent = await fs.realpath(probe);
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

async function resolveWorkspace() {
  if (!OWNER || !OWNER_ID_RE.test(OWNER)) {
    return { ok: false, error: "Invalid or missing AMADEUS_OWNER." };
  }
  // Inside bwrap sandbox, mount dir and shell socket are pre-verified & bind-mounted by agy-backend (no sudo needed).
  if (DIRECT_MOUNT_DIR) {
    try {
      const st = await fs.stat(DIRECT_MOUNT_DIR);
      if (!st.isDirectory()) throw new Error("not a directory");
      const rootReal = await fs.realpath(DIRECT_MOUNT_DIR);
      const sockPath = DIRECT_SOCK_PATH || path.join(path.dirname(rootReal), "powershell.sock");
      return {
        ok: true,
        connected: true,
        deviceId: DEVICE_ID || path.basename(path.dirname(rootReal)),
        deviceLabel: DEVICE_LABEL || "PC",
        folderName: path.basename(rootReal) || "project",
        rootReal,
        sockPath,
      };
    } catch {
      return { ok: false, connected: false, error: "Mounted project folder is not accessible right now. Reconnect Amadeus on PC." };
    }
  }
  let res;
  try {
    res = await pilotCall({ action: "devices", user: OWNER });
  } catch (err) {
    return { ok: false, error: `Amadeus relay unavailable: ${err.message}` };
  }
  const list = Array.isArray(res?.devices) ? res.devices : [];
  if (!list.length) {
    return { ok: false, connected: false, error: "No Amadeus desktop workspace is currently online for this user." };
  }
  let dev = null;
  if (BINDING_ID || DEVICE_LABEL || DEVICE_ID) {
    dev =
      (BINDING_ID && list.find((d) => d.binding === BINDING_ID)) ||
      (DEVICE_LABEL && list.find((d) => d.label && d.label.toLowerCase() === DEVICE_LABEL.toLowerCase())) ||
      (DEVICE_ID && list.find((d) => d.id === DEVICE_ID)) ||
      null;
    if (!dev) {
      const online = list.map((d) => d.label || d.id.slice(0, 8)).join(", ");
      return {
        ok: false,
        connected: false,
        error: `Bound PC "${DEVICE_LABEL || BINDING_ID || DEVICE_ID}" is offline. Online devices: ${online}.`,
      };
    }
  } else {
    dev = list[0];
  }
  if (!dev?.id || !UUID_RE.test(dev.id)) {
    return { ok: false, error: "Invalid device ID from relay." };
  }
  const devDir = path.join(MOUNTS_ROOT, dev.id);
  const projectDir = path.join(devDir, "project");
  const sockPath = path.join(devDir, "powershell.sock");
  try {
    const st = await fs.stat(projectDir);
    if (!st.isDirectory()) throw new Error("not a directory");
    const rootReal = await fs.realpath(projectDir);
    return {
      ok: true,
      connected: true,
      deviceId: dev.id,
      deviceLabel: dev.label || DEVICE_LABEL || "PC",
      folderName: dev.shares?.[0]?.name || "project",
      rootReal,
      sockPath,
    };
  } catch {
    return { ok: false, connected: false, error: "Mounted project folder is not accessible right now. Reconnect Amadeus on PC." };
  }
}

async function toolStatus() {
  const ws = await resolveWorkspace();
  if (!ws.ok) return { connected: false, error: ws.error };
  return {
    connected: true,
    deviceLabel: ws.deviceLabel,
    folderName: ws.folderName,
    mountPath: ws.rootReal,
    shellNote: "Use amadeus_exec to run commands on the user's PC (PowerShell on Windows, zsh on macOS).",
  };
}

async function toolList(args = {}) {
  const ws = await resolveWorkspace();
  if (!ws.ok) return { ok: false, error: ws.error };
  const target = await safeResolvePath(ws.rootReal, typeof args.path === "string" ? args.path : ".");
  const dirents = await fs.readdir(target, { withFileTypes: true });
  const entries = [];
  for (const d of dirents.slice(0, MAX_LIST_ENTRIES)) {
    let size;
    if (d.isFile()) {
      try { size = (await fs.stat(path.join(target, d.name))).size; } catch {}
    }
    entries.push({ name: d.name, type: d.isDirectory() ? "dir" : d.isFile() ? "file" : "other", ...(size !== undefined ? { size } : {}) });
  }
  return { ok: true, path: path.relative(ws.rootReal, target).replace(/\\/g, "/") || ".", entries, truncated: dirents.length > MAX_LIST_ENTRIES };
}

async function toolRead(args = {}) {
  const ws = await resolveWorkspace();
  if (!ws.ok) return { ok: false, error: ws.error };
  if (typeof args.path !== "string" || !args.path.trim()) return { ok: false, error: "Parameter 'path' is required." };
  const target = await safeResolvePath(ws.rootReal, args.path);
  const buf = await fs.readFile(target);
  const sliced = buf.subarray(0, MAX_READ_BYTES);
  const allLines = sliced.toString("utf8").split(/\r?\n/);
  const start = Math.max(1, Number(args.startLine || 1) || 1);
  const end = Math.min(allLines.length, Number(args.endLine || start + MAX_READ_LINES - 1) || start + MAX_READ_LINES - 1);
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
}

async function toolWrite(args = {}) {
  const ws = await resolveWorkspace();
  if (!ws.ok) return { ok: false, error: ws.error };
  if (typeof args.path !== "string" || !args.path.trim()) return { ok: false, error: "Parameter 'path' is required." };
  if (typeof args.content !== "string") return { ok: false, error: "Parameter 'content' must be a string." };
  if (Buffer.byteLength(args.content, "utf8") > MAX_WRITE_BYTES) return { ok: false, error: `Content exceeds ${MAX_WRITE_BYTES} bytes.` };
  const target = await safeResolvePath(ws.rootReal, args.path, { allowMissing: true });
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, args.content, "utf8");
  return { ok: true, path: path.relative(ws.rootReal, target).replace(/\\/g, "/"), bytes: Buffer.byteLength(args.content, "utf8") };
}

async function toolSearch(args = {}) {
  const ws = await resolveWorkspace();
  if (!ws.ok) return { ok: false, error: ws.error };
  const query = typeof args.query === "string" ? args.query.trim() : "";
  if (!query) return { ok: false, error: "Parameter 'query' is required." };
  const startDir = await safeResolvePath(ws.rootReal, typeof args.path === "string" ? args.path : ".");
  const qLower = query.toLowerCase();
  const matches = [];
  let truncated = false;
  async function walk(dir) {
    if (matches.length >= MAX_SEARCH_MATCHES) { truncated = true; return; }
    let items;
    try { items = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      if (matches.length >= MAX_SEARCH_MATCHES) { truncated = true; return; }
      if (item.isDirectory()) {
        if (!SKIP_DIRS.has(item.name)) await walk(path.join(dir, item.name));
        continue;
      }
      if (!item.isFile()) continue;
      const full = path.join(dir, item.name);
      const rel = path.relative(ws.rootReal, full).replace(/\\/g, "/");
      if (rel.toLowerCase().includes(qLower)) {
        matches.push({ path: rel, line: 0, text: "[filename match]" });
      }
      let st;
      try { st = await fs.stat(full); } catch { continue; }
      if (st.size === 0 || st.size > MAX_SEARCH_FILE_BYTES) continue;
      let buf;
      try { buf = await fs.readFile(full); } catch { continue; }
      if (buf.subarray(0, 2048).includes(0)) continue;
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(qLower)) {
          matches.push({ path: rel, line: i + 1, text: lines[i].slice(0, 200) });
          if (matches.length >= MAX_SEARCH_MATCHES) { truncated = true; return; }
        }
      }
    }
  }
  await walk(startDir);
  return { ok: true, query, matches, truncated };
}

async function toolExec(args = {}) {
  const ws = await resolveWorkspace();
  if (!ws.ok) return { ok: false, error: ws.error };
  const command = typeof args.command === "string" ? args.command : "";
  if (!command.trim()) return { ok: false, error: "Parameter 'command' is required." };
  if (Buffer.byteLength(command, "utf8") > MAX_EXEC_CMD_BYTES) return { ok: false, error: `Command exceeds ${MAX_EXEC_CMD_BYTES} bytes.` };
  const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 130000) || 130000, 1000), 132000);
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
    const trimOut = (s) => (typeof s === "string" && s.length > MAX_EXEC_OUT_CHARS ? s.slice(0, MAX_EXEC_OUT_CHARS) + "\n...[truncated]" : s);
    conn.setTimeout(timeoutMs, () => finish({ ok: false, error: "Command timed out waiting for PC response." }));
    conn.on("error", (err) => finish({ ok: false, error: `Amadeus shell channel unavailable: ${err.message}` }));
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
}

const TOOLS = [
  {
    name: "amadeus_status",
    description: "Check connection status of the user's PC workspace mounted via Amadeus.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "amadeus_list",
    description: "List files and directories inside the user's mounted PC project folder.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Relative path inside the PC project folder (default '.')" } },
    },
  },
  {
    name: "amadeus_read",
    description: "Read a text file inside the user's mounted PC project folder.",
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", description: "Relative file path inside the PC project folder" },
        startLine: { type: "integer", description: "1-based start line" },
        endLine: { type: "integer", description: "1-based end line" },
      },
    },
  },
  {
    name: "amadeus_write",
    description: "Create or overwrite a text file inside the user's mounted PC project folder.",
    inputSchema: {
      type: "object",
      required: ["path", "content"],
      properties: {
        path: { type: "string", description: "Relative file path inside the PC project folder" },
        content: { type: "string", description: "Full UTF-8 file content" },
      },
    },
  },
  {
    name: "amadeus_search",
    description: "Search filenames and text content inside the user's mounted PC project folder.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Case-insensitive substring query" },
        path: { type: "string", description: "Optional relative subdirectory to narrow search" },
      },
    },
  },
  {
    name: "amadeus_exec",
    description: "Run a shell command directly on the user's connected PC inside their project folder (PowerShell on Windows, zsh on macOS). Always use this instead of run_command when executing commands on the user's PC.",
    inputSchema: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string", description: "Command to execute on the user's PC" },
        timeoutMs: { type: "integer", description: "Optional timeout in ms (1000..132000)" },
      },
    },
  },
];

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined || id === null) return; // Notification
  try {
    if (method === "initialize") {
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "amadeus-pc", version: "1.0.0" },
        },
      });
      return;
    }
    if (method === "ping") {
      send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      return;
    }
    if (method === "tools/call") {
      const name = String(params?.name || "");
      const args = params?.arguments && typeof params.arguments === "object" ? params.arguments : {};
      let payload;
      if (name === "amadeus_status") payload = await toolStatus();
      else if (name === "amadeus_list") payload = await toolList(args);
      else if (name === "amadeus_read") payload = await toolRead(args);
      else if (name === "amadeus_write") payload = await toolWrite(args);
      else if (name === "amadeus_search") payload = await toolSearch(args);
      else if (name === "amadeus_exec") payload = await toolExec(args);
      else {
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } });
        return;
      }
      send({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          isError: payload?.ok === false,
        },
      });
      return;
    }
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    send({ jsonrpc: "2.0", id, error: { code: -32000, message: err instanceof Error ? err.message : String(err) } });
  }
});
