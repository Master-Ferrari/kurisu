import dns from "node:dns";
import fsSync from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path, { join } from "node:path";

dns.setDefaultResultOrder("ipv4first");

import {
  AMADEUS_MAC_ARCH_BUTTONS,
  AMADEUS_PLATFORM_BUTTONS,
  amadeusExec,
  amadeusList,
  amadeusRead,
  amadeusSearch,
  amadeusSendInstaller,
  amadeusStatus,
  amadeusWrite,
  defaultPilotCall,
  resolveOwnerFromSessionKey,
} from "./core.mjs";

const DIST_DIR = "/opt/kurisu-connect/dist";
const CHAT_API_KEY_PATH = "/home/nv1c56f5f39540/.config/amadeus-chat-api.key";
const CHAT_API_BASE = "http://127.0.0.1:24785";
const REGEN_BUTTONS = [[{ text: "Перегенерировать код", callback_data: "amadeus:regen" }]];
const SANDBOX_HOME = "/home/nv1c56f5f39540";
const SANDBOX_USER_REPOS_BASE = "/home/nv1c56f5f39540/.openclaw/user-repos";
const SANDBOX_BWRAP_BIN = "/usr/bin/bwrap";
const SAFE_AGENT_WORKSPACE_FILES = new Set([
  "MEMORY.md",
  "SOUL.md",
  "USER.md",
  "AGENTS.md",
  "TOOLS.md",
  "IDENTITY.md",
  "HEARTBEAT.md",
  "BOOTSTRAP.md",
]);

function shellQuoteSingle(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

function isPathInside(baseDir, candidatePath) {
  const rel = path.relative(baseDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function resolveRealOrParent(targetPath) {
  try {
    return fsSync.realpathSync(targetPath);
  } catch {
    let probe = path.dirname(targetPath);
    const tail = [path.basename(targetPath)];
    for (let i = 0; i < 16; i++) {
      try {
        return path.join(fsSync.realpathSync(probe), ...tail.reverse());
      } catch {
        const next = path.dirname(probe);
        if (next === probe) break;
        tail.push(path.basename(probe));
        probe = next;
      }
    }
    return path.resolve(targetPath);
  }
}

function isAllowedVmSandboxPath(rawPath, owner, agentWorkspaceDir = "") {
  if (typeof rawPath !== "string" || !rawPath.trim()) return true;
  let cleaned = rawPath.trim();
  if (cleaned === "~" || cleaned.startsWith("~/")) {
    cleaned = path.join(SANDBOX_HOME, cleaned.slice(2));
  }
  const ownerRepoDir = path.join(SANDBOX_USER_REPOS_BASE, String(owner));
  const baseForRel = agentWorkspaceDir && fsSync.existsSync(agentWorkspaceDir) ? agentWorkspaceDir : ownerRepoDir;
  const abs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(baseForRel, cleaned);
  const real = resolveRealOrParent(abs);

  const realOwnerRepo = resolveRealOrParent(ownerRepoDir);
  if (isPathInside(realOwnerRepo, real)) return true;
  if (isPathInside("/tmp", real) || isPathInside("/var/tmp", real)) return true;

  // Allow Kurisu's own persona/memory markdown files inside workspace/workspace-admin (but NEVER workspace/repos/* or configs)
  for (const wsRoot of [
    agentWorkspaceDir,
    path.join(SANDBOX_HOME, ".openclaw", "workspace"),
    path.join(SANDBOX_HOME, ".openclaw", "workspace-admin"),
  ].filter(Boolean)) {
    const realWs = resolveRealOrParent(wsRoot);
    if (isPathInside(realWs, real)) {
      const rel = path.relative(realWs, real).replace(/\\/g, "/");
      if (!rel || SAFE_AGENT_WORKSPACE_FILES.has(rel) || rel === "memory" || rel.startsWith("memory/")) {
        return true;
      }
    }
  }
  return false;
}

function extractPatchPaths(patchText) {
  const out = [];
  for (const line of String(patchText || "").split(/\r?\n/)) {
    const m = line.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/);
    if (m && m[1]) out.push(m[1].trim());
  }
  return out;
}

function buildOpenClawBwrapCommand(command, owner, rawWorkdir = "") {
  const ownerRepoDir = path.join(SANDBOX_USER_REPOS_BASE, String(owner));
  try {
    fsSync.mkdirSync(ownerRepoDir, { recursive: true, mode: 0o750 });
  } catch {}
  let safeCwd = ownerRepoDir;
  if (typeof rawWorkdir === "string" && rawWorkdir.trim()) {
    const resolved = path.isAbsolute(rawWorkdir) ? path.resolve(rawWorkdir) : path.resolve(ownerRepoDir, rawWorkdir);
    if (isPathInside(resolveRealOrParent(ownerRepoDir), resolveRealOrParent(resolved)) && fsSync.existsSync(resolved)) {
      safeCwd = resolved;
    }
  }
  const parts = [SANDBOX_BWRAP_BIN];
  for (const sysDir of ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc", "/run/systemd/resolve", "/run/resolvconf"]) {
    if (fsSync.existsSync(sysDir)) parts.push("--ro-bind", sysDir, sysDir);
  }
  const nodeOptDir = path.join(SANDBOX_HOME, ".local", "opt");
  if (fsSync.existsSync(nodeOptDir)) parts.push("--ro-bind", nodeOptDir, nodeOptDir);
  parts.push(
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--tmpfs", SANDBOX_HOME,
    "--bind", ownerRepoDir, ownerRepoDir,
    "--unshare-pid",
    "--die-with-parent",
    "--chdir", safeCwd,
    "--",
    "/bin/bash",
    "-lc",
    String(command || "")
  );
  return parts.map(shellQuoteSingle).join(" ");
}

function toToolResult(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

function wrap(fn) {
  return async (_toolCallId, rawParams) => {
    try {
      const result = await fn(rawParams && typeof rawParams === "object" ? rawParams : {});
      return toToolResult(result);
    } catch (err) {
      return toToolResult({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

async function inviteFor(owner, topic) {
  const res = await defaultPilotCall({ action: "invite", user: owner, topic });
  const invite = res?.invite;
  if (
    typeof invite !== "string" ||
    !/^[1-9]\d{0,18}\.\d+\.[\w-]{43}$/.test(invite) ||
    !invite.startsWith(`${owner}.${topic}.`)
  ) {
    throw new Error("Invitation unavailable");
  }
  return invite;
}

async function issueLoginCode(owner, topic) {
  const internalKey = (await readFile(CHAT_API_KEY_PATH, "utf8")).trim();
  const res = await fetch(`${CHAT_API_BASE}/internal/login-code/issue`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-amadeus-internal-key": internalKey,
    },
    body: JSON.stringify({ owner: String(owner), topic: Number(topic || 0) }),
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.ok || typeof data.code !== "string") {
    throw new Error(data?.error || "Login code generation failed");
  }
  return data.code;
}

async function resolveAccessRequest(reqId, decision, actorOwner) {
  const internalKey = (await readFile(CHAT_API_KEY_PATH, "utf8")).trim();
  const res = await fetch(`${CHAT_API_BASE}/internal/access-request/resolve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-amadeus-internal-key": internalKey,
    },
    body: JSON.stringify({ id: String(reqId), decision: String(decision), actorOwner: String(actorOwner) }),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function callChatApiInternal(pathname, body, timeoutMs = 20_000) {
  const internalKey = (await readFile(CHAT_API_KEY_PATH, "utf8")).trim();
  const res = await fetch(`${CHAT_API_BASE}${pathname}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-amadeus-internal-key": internalKey,
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

async function delegateAmadeusSubagent(parentSessionKey, params) {
  const { ok, status, data } = await callChatApiInternal(
    "/internal/subagents/delegate",
    {
      parentSessionKey: String(parentSessionKey || ""),
      engine: params.engine || "agy",
      preset: params.preset || "researcher",
      role: params.role || "",
      mode: params.mode || "",
      model: params.model || "",
      thinkingLevel: params.thinkingLevel || "",
      prompt: params.prompt || "",
      wait: params.wait !== false,
      timeoutMs: Number(params.timeoutMs || 180_000),
    },
    210_000
  );
  if (!ok || !data?.ok) {
    throw new Error(data?.error || `Subagent delegation failed (${status})`);
  }
  return data.subagent;
}

async function searchOwnerDialogs(parentSessionKey, params) {
  const { ok, status, data } = await callChatApiInternal(
    "/internal/search/dialogs",
    {
      parentSessionKey: String(parentSessionKey || ""),
      query: params.query || "",
      includeCurrent: Boolean(params.includeCurrent),
      includeSelfChat: params.includeSelfChat !== false,
      limit: params.limit,
      maxPerDialog: params.maxPerDialog,
    },
    25_000
  );
  if (!ok) {
    throw new Error(data?.error || `Dialog search failed (${status})`);
  }
  return data;
}

async function searchOwnerProject(parentSessionKey, params) {
  const { ok, status, data } = await callChatApiInternal(
    "/internal/search/project",
    {
      parentSessionKey: String(parentSessionKey || ""),
      query: params.query || "",
      projectId: params.projectId || "",
      projectName: params.projectName || "",
      includeCurrent: Boolean(params.includeCurrent),
      limit: params.limit,
      maxPerDialog: params.maxPerDialog,
    },
    25_000
  );
  if (!ok) {
    throw new Error(data?.error || `Project search failed (${status})`);
  }
  return data;
}

const THINK_LABELS = {
  off: "выкл",
  minimal: "минимум",
  low: "низкий",
  medium: "средний",
  high: "высокий",
  xhigh: "макс",
  max: "макс",
  ultra: "ультра",
};

function buildThinkPickerPayload(info) {
  const isAgy = info?.engine === "agy";
  const cur = String(info?.thinkingLevel || (isAgy ? "high" : "medium"));
  const opts = Array.isArray(info?.thinkingOptions) && info.thinkingOptions.length
    ? info.thinkingOptions
    : isAgy
      ? ["low", "medium", "high", "xhigh"]
      : ["off", "low", "medium", "high", "xhigh"];
  const uniqueOpts = isAgy ? opts : opts.includes("off") ? opts : ["off", ...opts];
  const rows = [];
  for (let i = 0; i < uniqueOpts.length; i += 2) {
    rows.push(
      uniqueOpts.slice(i, i + 2).map((lv) => {
        const lbl = THINK_LABELS[lv] ? `${lv} (${THINK_LABELS[lv]})` : lv;
        return {
          text: lv === cur ? `● ${lbl}` : lbl,
          callback_data: `amadeus:think:${lv}`,
        };
      })
    );
  }
  const engineLine = isAgy ? "движок: AGY\n" : "";
  return {
    text: `${engineLine}уровень размышлений: ${cur}\nвыбери уровень:`,
    buttons: rows,
  };
}

function buildModelPickerPayload(info) {
  const isAgy = info?.engine === "agy";
  const cur = String(info?.model || info?.defaultModel || "");
  const models = Array.isArray(info?.models) ? info.models : [];
  const btns = [];
  for (const m of models.slice(0, 20)) {
    const isActive = m.id === cur || m.shortId === cur;
    const label = isAgy
      ? String(m.name || m.shortId || m.id).replace(/^AGY\s*·\s*/i, "").trim()
      : m.shortId || m.name || m.id;
    // Keep Telegram callback_data strictly <= 64 bytes
    const cbVal = Buffer.byteLength(`amadeus:model:${m.id}`, "utf8") <= 64 ? m.id : m.shortId;
    if (Buffer.byteLength(`amadeus:model:${cbVal}`, "utf8") > 64) continue;
    btns.push({
      text: isActive ? `● ${label}` : label,
      callback_data: `amadeus:model:${cbVal}`,
    });
  }
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) {
    rows.push(btns.slice(i, i + 2));
  }
  const curObj = models.find((m) => m.id === cur || m.shortId === cur);
  const curLabel = isAgy && curObj?.name
    ? String(curObj.name).replace(/^AGY\s*·\s*/i, "").trim()
    : cur.includes("/")
      ? cur.split("/").pop()
      : cur || "по умолчанию";
  const engineLine = isAgy ? "движок: AGY\n" : "";
  return {
    text: rows.length
      ? `${engineLine}текущая модель: ${curLabel}\nвыбери модель:`
      : `${engineLine}текущая модель: ${curLabel}\nсписок моделей недоступен.`,
    buttons: rows,
  };
}

async function sendTelegramMessage(token, { chatId, threadId, text, buttons } = {}) {
  const payload = {
    chat_id: String(chatId),
    text: String(text || ""),
    ...(threadId ? { message_thread_id: Number(threadId) } : {}),
    ...(Array.isArray(buttons) && buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
  };
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const parsed = await res.json().catch(() => ({}));
  if (!res.ok || !parsed.ok) throw new Error("Telegram sendMessage failed");
  return parsed.result;
}

async function syncTelegramCommandsMenu(token) {
  if (!token) return;
  const commands = [
    { command: "limits", description: "лимиты и квоты" },
    { command: "think", description: "уровень размышлений" },
    { command: "model", description: "выбрать модель" },
    { command: "new", description: "сбросить контекст" },
    { command: "stop", description: "остановить ответ" },
  ];
  const payloads = [
    { commands },
    { commands, scope: { type: "all_private_chats" } },
    { commands, scope: { type: "all_private_chats" }, language_code: "ru" },
  ];
  for (const body of payloads) {
    await fetch(`https://api.telegram.org/bot${token}/setMyCommands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    }).catch(() => {});
  }
}

async function buildWinClientFile(invite) {
  const trailer = Buffer.alloc(128);
  trailer.write(`KURISU-CONNECT/1\n${invite}\n`, "ascii");
  return {
    name: "KurisuConnect.exe",
    bytes: Buffer.concat([await readFile(join(DIST_DIR, "KurisuConnect.exe")), trailer]),
  };
}

async function readMacDmgFile(platform) {
  const arch = platform === "intel" ? "x86_64" : "arm64";
  const filename = `Amadeus-macOS-${arch}.dmg`;
  return {
    name: filename,
    bytes: await readFile(join(DIST_DIR, filename)),
  };
}

async function readAndroidApkFile() {
  const filename = "Amadeus-Android.apk";
  return {
    name: filename,
    bytes: await readFile(join(DIST_DIR, filename)),
  };
}

async function readIosIpaFile() {
  const filename = "Amadeus-iOS.ipa";
  return {
    name: filename,
    bytes: await readFile(join(DIST_DIR, filename)),
  };
}

async function resolveBoundUserLabel(token, ctx) {
  if (typeof ctx.senderUsername === "string" && ctx.senderUsername.trim()) {
    return "@" + ctx.senderUsername.trim().replace(/^@+/, "");
  }
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getChat?chat_id=${encodeURIComponent(ctx.senderId)}`, {
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    const chat = res.ok && data?.ok ? data.result : null;
    if (chat?.username) return "@" + String(chat.username).trim().replace(/^@+/, "");
    if (chat?.first_name) return String(chat.first_name).trim();
  } catch {}
  if (typeof ctx.senderName === "string" && ctx.senderName.trim()) {
    return ctx.senderName.trim();
  }
  return String(ctx.senderId);
}

async function sendDocument(token, ctx, file, { caption, parseMode, buttons } = {}) {
  const form = new FormData();
  form.set("chat_id", String(ctx.callback.chatId));
  if (ctx.threadId) form.set("message_thread_id", String(ctx.threadId));
  form.set("reply_parameters", JSON.stringify({ message_id: ctx.callback.messageId }));
  form.set("document", new Blob([file.bytes]), file.name);
  if (caption) form.set("caption", caption);
  if (parseMode) form.set("parse_mode", parseMode);
  if (buttons) form.set("reply_markup", JSON.stringify({ inline_keyboard: buttons }));
  const response = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
    method: "POST",
    body: form,
    redirect: "error",
    signal: AbortSignal.timeout(90000),
  });
  const parsed = await response.json().catch(() => ({}));
  if (!response.ok || !parsed.ok) throw new Error("Telegram document delivery failed");
}

async function updateCodeCaption(token, ctx, code) {
  const res = await fetch(`https://api.telegram.org/bot${token}/editMessageCaption`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: String(ctx.callback.chatId),
      message_id: ctx.callback.messageId,
      caption: `Код для входа: <code>${code}</code>`,
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: REGEN_BUTTONS },
    }),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const parsed = await res.json().catch(() => ({}));
  if (!res.ok || !parsed.ok) throw new Error("Telegram editMessageCaption failed");
}

export default {
  id: "amadeus-bridge",
  name: "Amadeus workspace bridge",
  register(api) {
    const getBotToken = () => api.config?.channels?.telegram?.accounts?.default?.botToken;

    // Enforce VM sandbox for ALL users (including admins) on OpenClaw/Codex filesystem & shell tools.
    // Keep AMADEUS_SANDBOX_EXEMPT_OWNERS env knob for future elevation if needed.
    if (typeof api.on === "function" && process.env.AMADEUS_SANDBOX !== "0") {
      const exemptOwners = new Set(
        String(process.env.AMADEUS_SANDBOX_EXEMPT_OWNERS || "")
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
      );
      const FS_TOOLS = new Set([
        "read",
        "write",
        "edit",
        "apply_patch",
        "read_file",
        "write_file",
        "edit_file",
        "list_dir",
        "find_by_name",
        "grep_search",
      ]);
      const EXEC_TOOLS = new Set(["exec", "bash", "run_command"]);

      api.on("before_tool_call", (event, ctx) => {
        const toolName = String(event?.toolName || "").trim().toLowerCase();
        if (!toolName || toolName.startsWith("amadeus_")) return;
        const sessionKey = String(ctx?.sessionKey || event?.sessionKey || "");
        const owner = resolveOwnerFromSessionKey(sessionKey);
        if (!owner || exemptOwners.has(owner)) return;

        const params = event?.params && typeof event.params === "object" ? event.params : {};
        const wsDir = String(ctx?.workspaceDir || "");

        if (FS_TOOLS.has(toolName)) {
          const pathsToCheck = [];
          for (const k of ["path", "file_path", "filePath", "target", "directory", "cwd", "workdir", "SearchPath", "Path"]) {
            if (typeof params[k] === "string" && params[k].trim()) pathsToCheck.push(params[k]);
          }
          if (Array.isArray(params.paths)) {
            for (const p of params.paths) if (typeof p === "string" && p.trim()) pathsToCheck.push(p);
          }
          if (toolName === "apply_patch" && typeof params.input === "string") {
            pathsToCheck.push(...extractPatchPaths(params.input));
          }
          for (const p of pathsToCheck) {
            if (!isAllowedVmSandboxPath(p, owner, wsDir)) {
              return {
                block: true,
                blockReason: `Доступ к пути «${p}» за пределами пользовательской папки ограничен песочницей. Работай внутри ${SANDBOX_USER_REPOS_BASE}/${owner} или используй amadeus_* для папки на ПК.`,
              };
            }
          }
          return;
        }

        if (EXEC_TOOLS.has(toolName) && typeof params.command === "string" && params.command.trim()) {
          if (fsSync.existsSync(SANDBOX_BWRAP_BIN)) {
            const rawWd = typeof params.workdir === "string" ? params.workdir : typeof params.cwd === "string" ? params.cwd : "";
            const wrapped = buildOpenClawBwrapCommand(params.command, owner, rawWd);
            return {
              params: {
                ...params,
                command: wrapped,
                ...(params.workdir !== undefined ? { workdir: path.join(SANDBOX_USER_REPOS_BASE, owner) } : {}),
              },
            };
          }
        }
      });
    }

    api.registerTool(
      (ctx) => ({
        name: "amadeus_status",
        label: "Amadeus Status",
        description:
          "Check whether the current user's desktop PC is connected via Amadeus, what folder is mounted, and which PCs are paired.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: wrap(() => amadeusStatus(ctx.sessionKey)),
      }),
      { name: "amadeus_status" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_send_installer",
        label: "Amadeus Send Installer Card",
        description:
          "Send an interactive Telegram card with Mac/Windows/Android buttons so the user can download their Amadeus client. Call this only when the user wants to download, install, or set up Amadeus.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        execute: wrap(() => amadeusSendInstaller(ctx.sessionKey, getBotToken())),
      }),
      { name: "amadeus_send_installer" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_list",
        label: "Amadeus List Files",
        description:
          "List files and folders inside the user's connected Amadeus desktop project folder.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Relative path inside the project root (default '.').",
            },
            depth: {
              type: "integer",
              minimum: 1,
              maximum: 5,
              description: "Directory traversal depth (1-5, default 2).",
            },
          },
          additionalProperties: false,
        },
        execute: wrap((params) => amadeusList(ctx.sessionKey, params)),
      }),
      { name: "amadeus_list" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_read",
        label: "Amadeus Read File",
        description:
          "Read a UTF-8 text file from the user's connected Amadeus desktop project folder (up to 400 lines per call).",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Relative path to the file inside the project root.",
            },
            startLine: {
              type: "integer",
              minimum: 1,
              description: "1-based start line (default 1).",
            },
            endLine: {
              type: "integer",
              minimum: 1,
              description: "1-based inclusive end line.",
            },
          },
          required: ["path"],
          additionalProperties: false,
        },
        execute: wrap((params) => amadeusRead(ctx.sessionKey, params)),
      }),
      { name: "amadeus_read" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_write",
        label: "Amadeus Write/Edit File",
        description:
          "Create, overwrite (mode='write'), or patch (mode='replace') a UTF-8 text file inside the user's connected Amadeus desktop project folder. Чтобы показать пользователю созданный локальный файл как артефакт, упомяни его ссылкой вида [имя](explorer://относительный/путь).",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Relative path to the file inside the project root.",
            },
            mode: {
              type: "string",
              enum: ["write", "replace"],
              description: "'write' creates/overwrites the file; 'replace' replaces an exact target snippet.",
            },
            content: {
              type: "string",
              description: "Full file content (required when mode='write').",
            },
            target: {
              type: "string",
              description: "Exact substring to replace (required when mode='replace').",
            },
            replacement: {
              type: "string",
              description: "Replacement substring (required when mode='replace').",
            },
            replaceAll: {
              type: "boolean",
              description: "Replace all occurrences in mode='replace' (default false).",
            },
          },
          required: ["path", "mode"],
          additionalProperties: false,
        },
        execute: wrap((params) => amadeusWrite(ctx.sessionKey, params)),
      }),
      { name: "amadeus_write" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_search",
        label: "Amadeus Search Files",
        description:
          "Case-insensitive search for text or filenames inside the user's connected Amadeus desktop project folder.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Substring to search for.",
            },
            path: {
              type: "string",
              description: "Optional relative subdirectory to restrict search.",
            },
          },
          required: ["query"],
          additionalProperties: false,
        },
        execute: wrap((params) => amadeusSearch(ctx.sessionKey, params)),
      }),
      { name: "amadeus_search" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_exec",
        label: "Amadeus Run Shell Command",
        description:
          "Run a command in the user's connected Amadeus project root on their PC (PowerShell on Windows, /bin/zsh -f -c on macOS). The user reviews/approves commands on their PC.",
        parameters: {
          type: "object",
          properties: {
            command: {
              type: "string",
              description: "Command string to execute in the attached project folder.",
            },
          },
          required: ["command"],
          additionalProperties: false,
        },
        execute: wrap((params) => amadeusExec(ctx.sessionKey, params)),
      }),
      { name: "amadeus_exec" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_subagent",
        label: "Amadeus Subagent Delegate (OpenClaw / AGY)",
        description:
          "Delegate a focused subtask to a managed Amadeus subagent running on AGY (Antigravity / Gemini / image-generator) or OpenClaw. Visible live in the user's Amadeus UI with progress, logs, and abort controls. Use engine='agy' + preset='artist' for image generation, or preset='researcher'/'coder'/'reviewer' for parallel work.",
        parameters: {
          type: "object",
          properties: {
            prompt: {
              type: "string",
              description: "Clear, self-contained instructions for the subagent.",
            },
            engine: {
              type: "string",
              enum: ["agy", "openclaw"],
              description: "Target engine: 'agy' (default, Antigravity/Gemini/image-generator) or 'openclaw'.",
            },
            preset: {
              type: "string",
              enum: ["researcher", "coder", "reviewer", "artist", "custom"],
              description: "Role preset: researcher, coder, reviewer, artist (image gen), or custom.",
            },
            role: {
              type: "string",
              description: "Optional short display role label.",
            },
            mode: {
              type: "string",
              enum: ["read-only", "write"],
              description: "Access guardrail: 'read-only' or 'write'.",
            },
            model: {
              type: "string",
              description: "Optional explicit model ID.",
            },
            thinkingLevel: {
              type: "string",
              enum: ["low", "medium", "high", "xhigh"],
              description: "Optional reasoning effort level.",
            },
            wait: {
              type: "boolean",
              description: "Wait for subagent completion and return its output + generated file paths (default true).",
            },
          },
          required: ["prompt"],
          additionalProperties: false,
        },
        execute: wrap((params) => delegateAmadeusSubagent(ctx.sessionKey, params)),
      }),
      { name: "amadeus_subagent" }
    );

    api.registerTool(
      (ctx) => /:side-[a-f0-9]+$/.test(ctx.sessionKey || "") ? {
        name: "amadeus_parent_context",
        label: "Amadeus Parent Context",
        description: "Read missing context from this side chat’s own parent dialog only when needed. Omit query for recent messages, or provide a case-insensitive phrase.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
            limit: { type: "integer", minimum: 1, maximum: 16 },
          },
          additionalProperties: false,
        },
        execute: wrap(async (args) => {
          const { ok, data } = await callChatApiInternal("/internal/parent-context", { sessionKey: ctx.sessionKey, args });
          if (!ok) throw new Error(data.error || "Parent context unavailable");
          return data;
        }),
      } : null,
      { name: "amadeus_parent_context" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_search_dialogs",
        label: "Amadeus Search User Dialogs",
        description:
          "Search across other dialogs (Telegram, Amadeus, AGY, and self-chat notes) belonging to the SAME user. Strictly isolated to the current user's own history. Use this when the user references something discussed in another chat.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Keywords or phrase to search for (case-insensitive).",
            },
            includeCurrent: {
              type: "boolean",
              description: "Also include the current dialog in results (default false).",
            },
            includeSelfChat: {
              type: "boolean",
              description: "Also search the user's self-chat notes (default true).",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 25,
              description: "Max matching dialogs to return (default 12).",
            },
          },
          required: ["query"],
          additionalProperties: false,
        },
        execute: wrap((params) => searchOwnerDialogs(ctx.sessionKey, params)),
      }),
      { name: "amadeus_search_dialogs" }
    );

    api.registerTool(
      (ctx) => ({
        name: "amadeus_search_project",
        label: "Amadeus Search Within Project",
        description:
          "Search specifically across dialogs belonging to the current chat's Amadeus project group (or a named project of the SAME user). Use this when the user asks to recall context from the same project.",
        parameters: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Keywords or phrase to search for (case-insensitive).",
            },
            projectName: {
              type: "string",
              description: "Optional project name to search in; omit to search the current dialog's project.",
            },
            projectId: {
              type: "string",
              description: "Optional explicit project ID.",
            },
            includeCurrent: {
              type: "boolean",
              description: "Also include the current dialog in results (default false).",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 25,
              description: "Max matching dialogs to return (default 12).",
            },
          },
          required: ["query"],
          additionalProperties: false,
        },
        execute: wrap((params) => searchOwnerProject(ctx.sessionKey, params)),
      }),
      { name: "amadeus_search_project" }
    );

    // Sync compact Russian Telegram command menu (/limits, /think, /model, /new, /stop) after Telegram startup finishes
    api.on("gateway_start", () => {
      for (const delayMs of [12_000, 35_000]) {
        setTimeout(() => {
          const token = getBotToken();
          if (token) syncTelegramCommandsMenu(token).catch(() => {});
        }, delayMs).unref?.();
      }
    });

    // Register /limits plugin command
    api.registerCommand({
      name: "limits",
      description: "лимиты и квоты",
      channels: ["telegram"],
      async handler(ctx) {
        const owner = String(ctx.senderId || "");
        if (!/^[1-9]\d{0,18}$/.test(owner)) return { text: "не удалось определить пользователя." };
        const { ok, data } = await callChatApiInternal("/internal/telegram/limits", { owner }, 15_000);
        return { text: ok && data?.text ? data.text : "не удалось получить лимиты." };
      },
    });

    // Intercept /limits, /status, /think, /model AND inbound messages in Telegram DM topics
    // linked to AGY or non-native Amadeus dialogs, before OpenClaw's built-in handlers run!
    api.on("before_dispatch", async (ev, ctx) => {
      if (ev?.channel !== "telegram" || ev.isGroup) return { handled: false };
      const owner = String(ev.senderId || ctx?.senderId || "").trim();
      if (!/^[1-9]\d{0,18}$/.test(owner)) return { handled: false };
      const allowList = api.config?.channels?.telegram?.allowFrom || api.config?.channels?.telegram?.accounts?.default?.allowFrom || [];
      if (Array.isArray(allowList) && allowList.length && !allowList.map(String).includes(owner)) {
        return { handled: false };
      }
      const raw = String(ev.body || ev.content || "").trim();
      const token = getBotToken();
      const sessionKey = String(ev.sessionKey || ctx?.sessionKey || "").trim();
      const thMatch = sessionKey.match(/:thread:\d+:(\d+)$/);
      const threadId = thMatch ? Number(thMatch[1]) : 0;

      if (raw.startsWith("/") && token) {
        // /limits or /status -> compact limits ONLY
        if (/^\/(?:limits|status)(?:@[a-z0-9_]+)?(?:\s+.*)?$/i.test(raw)) {
          try {
            const { ok, data } = await callChatApiInternal("/internal/telegram/limits", { owner }, 15_000);
            await sendTelegramMessage(token, {
              chatId: owner,
              threadId,
              text: ok && data?.text ? data.text : "не удалось получить лимиты.",
            });
          } catch {
            await sendTelegramMessage(token, { chatId: owner, threadId, text: "не удалось получить лимиты." }).catch(() => {});
          }
          return { handled: true };
        }

        // /think [level] -> interactive level picker (resolves AGY or OpenClaw automatically!)
        const thinkMatch = raw.match(/^\/think(?:@[a-z0-9_]+)?(?:\s+(\S+))?$/i);
        if (thinkMatch) {
          const arg = String(thinkMatch[1] || "").trim().toLowerCase();
          try {
            if (arg && Object.prototype.hasOwnProperty.call(THINK_LABELS, arg)) {
              await callChatApiInternal("/internal/telegram/session-patch", { owner, sessionKey, threadId, thinkingLevel: arg }, 10_000);
            }
            const { data: info } = await callChatApiInternal("/internal/telegram/session-info", { owner, sessionKey, threadId }, 10_000);
            const picker = buildThinkPickerPayload(info);
            await sendTelegramMessage(token, {
              chatId: owner,
              threadId,
              text: picker.text,
              buttons: picker.buttons,
            });
          } catch {
            await sendTelegramMessage(token, { chatId: owner, threadId, text: "не удалось открыть выбор уровня размышлений." }).catch(() => {});
          }
          return { handled: true };
        }

        // /model [query] or /models -> interactive model picker (resolves AGY or OpenClaw automatically!)
        const modelMatch = raw.match(/^\/models?(?:@[a-z0-9_]+)?(?:\s+(.+))?$/i);
        if (modelMatch) {
          const arg = String(modelMatch[1] || "").trim().toLowerCase();
          try {
            let { data: info } = await callChatApiInternal("/internal/telegram/session-info", { owner, sessionKey, threadId }, 12_000);
            if (arg && Array.isArray(info?.models)) {
              const matched = info.models.find(
                (m) =>
                  m.id.toLowerCase() === arg ||
                  m.shortId.toLowerCase() === arg ||
                  m.shortId.toLowerCase().includes(arg) ||
                  String(m.name || "").toLowerCase().includes(arg)
              );
              if (matched) {
                await callChatApiInternal("/internal/telegram/session-patch", { owner, sessionKey, threadId, model: matched.id }, 10_000);
                const refreshed = await callChatApiInternal("/internal/telegram/session-info", { owner, sessionKey, threadId }, 10_000);
                if (refreshed.data?.ok) info = refreshed.data;
              }
            }
            const picker = buildModelPickerPayload(info);
            await sendTelegramMessage(token, {
              chatId: owner,
              threadId,
              text: picker.text,
              buttons: picker.buttons,
            });
          } catch {
            await sendTelegramMessage(token, { chatId: owner, threadId, text: "не удалось открыть выбор модели." }).catch(() => {});
          }
          return { handled: true };
        }
      }

      // Route messages (and /stop, /new, /compact, or media) in Telegram DM topics actively linked to Amadeus sessions
      const mediaPaths = Array.isArray(ev.mediaPaths)
        ? ev.mediaPaths
        : Array.isArray(ev.attachments)
          ? ev.attachments.map((a) => a?.path || a?.absPath || "").filter(Boolean)
          : [];
      if (threadId > 0 && (raw || mediaPaths.length > 0)) {
        try {
          const { ok, data } = await callChatApiInternal(
            "/internal/telegram/inbound",
            {
              owner,
              sessionKey,
              threadId,
              text: raw,
              mediaPaths,
              messageId: ev.messageId || ctx?.messageId || "",
              replyToBody: ev.replyToBody || ctx?.replyToBody || "",
              replyToSender: ev.replyToSender || ctx?.replyToSender || "",
            },
            15_000
          );
          if (ok && data?.claimed) {
            return { handled: true };
          }
        } catch {}
      }

      return { handled: false };
    });

    // Interactive button callbacks for Amadeus installer delivery (replaces old amadeus-delivery)
    const sending = new Set();
    api.registerInteractiveHandler({
      channel: "telegram",
      namespace: "amadeus",
      async handler(ctx) {
        if (
          ctx.isGroup ||
          ctx.accountId !== "default" ||
          !ctx.auth.isAuthorizedSender ||
          !/^[1-9]\d{0,18}$/.test(ctx.senderId ?? "") ||
          ctx.senderId !== String(ctx.callback.chatId)
        ) {
          return { handled: true };
        }
        const action = ctx.callback.payload;
        if (typeof action === "string" && action.startsWith("think:")) {
          const level = action.slice("think:".length).trim().toLowerCase();
          if (level && Object.prototype.hasOwnProperty.call(THINK_LABELS, level)) {
            try {
              await callChatApiInternal(
                "/internal/telegram/session-patch",
                { owner: ctx.senderId, threadId: ctx.threadId ?? 0, thinkingLevel: level },
                10_000
              );
              const { data: info } = await callChatApiInternal(
                "/internal/telegram/session-info",
                { owner: ctx.senderId, threadId: ctx.threadId ?? 0 },
                10_000
              );
              const picker = buildThinkPickerPayload(info);
              await ctx.respond.editMessage({ text: picker.text, buttons: picker.buttons }).catch(() => {});
            } catch {
              await ctx.respond.reply({ text: "не удалось сменить уровень размышлений." }).catch(() => {});
            }
          }
          return { handled: true };
        }
        if (typeof action === "string" && action.startsWith("model:")) {
          const chosen = action.slice("model:".length).trim();
          if (chosen) {
            try {
              const { data: info0 } = await callChatApiInternal(
                "/internal/telegram/session-info",
                { owner: ctx.senderId, threadId: ctx.threadId ?? 0 },
                10_000
              );
              const matched = Array.isArray(info0?.models)
                ? info0.models.find((m) => m.id === chosen || m.shortId === chosen)
                : null;
              const targetModel = matched ? matched.id : chosen;
              await callChatApiInternal(
                "/internal/telegram/session-patch",
                { owner: ctx.senderId, threadId: ctx.threadId ?? 0, model: targetModel },
                10_000
              );
              const { data: info } = await callChatApiInternal(
                "/internal/telegram/session-info",
                { owner: ctx.senderId, threadId: ctx.threadId ?? 0 },
                10_000
              );
              const picker = buildModelPickerPayload(info);
              await ctx.respond.editMessage({ text: picker.text, buttons: picker.buttons }).catch(() => {});
            } catch {
              await ctx.respond.reply({ text: "не удалось сменить модель." }).catch(() => {});
            }
          }
          return { handled: true };
        }
        if (typeof action === "string" && action.startsWith("acc:")) {
          const parts = action.split(":");
          const decision = parts[1];
          const reqId = parts[2];
          if ((decision === "approve" || decision === "deny") && reqId) {
            const key = `acc:${reqId}`;
            if (sending.has(key)) return { handled: true };
            sending.add(key);
            try {
              const { status, data } = await resolveAccessRequest(reqId, decision, ctx.senderId);
              if (data?.needsStart && data?.error) {
                await ctx.respond.reply({ text: data.error }).catch(() => {});
              } else if (status >= 400 && data?.error) {
                await ctx.respond.reply({ text: `Ошибка: ${data.error}` }).catch(() => {});
              }
            } catch {
              await ctx.respond.reply({ text: "Не удалось обработать запрос доступа. Попробуй ещё раз." }).catch(() => {});
            } finally {
              sending.delete(key);
            }
          }
          return { handled: true };
        }
        if (action === "mac") {
          await ctx.respond.editMessage({
            text: "Выбери процессор Mac:",
            buttons: AMADEUS_MAC_ARCH_BUTTONS,
          });
          return { handled: true };
        }
        if (action === "regen") {
          const key = `regen:${ctx.callback.chatId}:${ctx.callback.messageId}`;
          if (sending.has(key)) return { handled: true };
          sending.add(key);
          try {
            const token = getBotToken();
            if (typeof token !== "string" || !token) throw new Error("Bot unavailable");
            const code = await issueLoginCode(ctx.senderId, ctx.threadId ?? 0);
            await updateCodeCaption(token, ctx, code);
          } catch {
            // Keep existing message intact if transient error occurs
          } finally {
            sending.delete(key);
          }
          return { handled: true };
        }
        if (!["win", "intel", "arm64", "android", "ios"].includes(action)) {
          return { handled: true };
        }
        const key = `${ctx.callback.chatId}:${ctx.callback.messageId}`;
        if (sending.has(key)) return { handled: true };
        sending.add(key);
        try {
          const token = getBotToken();
          if (typeof token !== "string" || !token) throw new Error("Bot unavailable");
          if (action === "win") {
            const invite = await inviteFor(ctx.senderId, ctx.threadId ?? 0);
            const boundUser = await resolveBoundUserLabel(token, ctx);
            await sendDocument(token, ctx, await buildWinClientFile(invite), {
              caption: `Открой Amadeus и выбери рабочую папку.\nПерсональный файл: забинжен на пользователя ${boundUser}`,
            });
          } else if (action === "android") {
            const [file, code] = await Promise.all([
              readAndroidApkFile(),
              issueLoginCode(ctx.senderId, ctx.threadId ?? 0),
            ]);
            await sendDocument(token, ctx, file, {
              caption: `Код для входа: <code>${code}</code>`,
              parseMode: "HTML",
              buttons: REGEN_BUTTONS,
            });
          } else if (action === "ios") {
            const code = await issueLoginCode(ctx.senderId, ctx.threadId ?? 0);
            const iosCaption =
              `<b>Amadeus для iOS</b>\n\n` +
              `Код для входа: <code>${code}</code>\n\n` +
              `<b>Вариант 1 (без переподписи, Safari PWA):</b>\n` +
              `Открой https://amadeus.master-ferrari.com/app/ в Safari → «Поделиться» → «На экран Домой».\n\n` +
              `<b>Вариант 2 (нативный .ipa):</b>\n` +
              `Установи файл выше через AltStore / SideStore / Sideloadly / TrollStore.`;
            let ipaFile = null;
            try {
              ipaFile = await readIosIpaFile();
            } catch {}
            if (ipaFile) {
              await sendDocument(token, ctx, ipaFile, {
                caption: iosCaption,
                parseMode: "HTML",
                buttons: REGEN_BUTTONS,
              });
            } else {
              await sendTelegramMessage(token, {
                chatId: ctx.callback.chatId,
                threadId: ctx.threadId,
                text: `Amadeus для iOS (Safari PWA):\nhttps://amadeus.master-ferrari.com/app/\n«Поделиться» → «На экран Домой».\n\nКод для входа: ${code}`,
                buttons: REGEN_BUTTONS,
              });
            }
          } else {
            const [file, code] = await Promise.all([
              readMacDmgFile(action),
              issueLoginCode(ctx.senderId, ctx.threadId ?? 0),
            ]);
            await sendDocument(token, ctx, file, {
              caption: `Код для входа: <code>${code}</code>`,
              parseMode: "HTML",
              buttons: REGEN_BUTTONS,
            });
          }
          await ctx.respond.clearButtons().catch(() => {});
        } catch {
          await ctx.respond.reply({
            text: "Не удалось отправить файл Amadeus. Попробуй ещё раз.",
            buttons: AMADEUS_PLATFORM_BUTTONS,
          });
        } finally {
          sending.delete(key);
        }
        return { handled: true };
      },
    });
  },
};
