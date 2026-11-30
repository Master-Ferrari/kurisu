import { execFile } from "node:child_process";
import dns from "node:dns";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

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
} from "./core.mjs";

const execFileAsync = promisify(execFile);
const DIST_DIR = "/opt/kurisu-connect/dist";
const MAC_SCRIPT = "/opt/kurisu-connect/personalize-mac.py";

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

async function buildClientFile(platform, invite) {
  if (platform === "win") {
    const trailer = Buffer.alloc(128);
    trailer.write(`KURISU-CONNECT/1\n${invite}\n`, "ascii");
    return {
      name: "KurisuConnect.exe",
      bytes: Buffer.concat([await readFile(join(DIST_DIR, "KurisuConnect.exe")), trailer]),
    };
  }
  const arch = platform === "intel" ? "x86_64" : "arm64";
  const dir = await mkdtemp(join(tmpdir(), "amadeus-send-"));
  try {
    const filename = `Amadeus-macOS-${arch}.zip`;
    const output = join(dir, filename);
    await execFileAsync("python3", [MAC_SCRIPT, join(DIST_DIR, filename), output, invite], {
      timeout: 30000,
    });
    return { name: filename, bytes: await readFile(output) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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

async function sendDocument(token, ctx, file) {
  const boundUser = await resolveBoundUserLabel(token, ctx);
  const form = new FormData();
  form.set("chat_id", String(ctx.callback.chatId));
  if (ctx.threadId) form.set("message_thread_id", String(ctx.threadId));
  form.set("reply_parameters", JSON.stringify({ message_id: ctx.callback.messageId }));
  form.set("document", new Blob([file.bytes]), file.name);
  form.set(
    "caption",
    `Открой Amadeus и выбери рабочую папку.\nПерсональный файл: забинжен на пользователя ${boundUser}`
  );
  const response = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
    method: "POST",
    body: form,
    redirect: "error",
    signal: AbortSignal.timeout(90000),
  });
  const parsed = await response.json().catch(() => ({}));
  if (!response.ok || !parsed.ok) throw new Error("Telegram document delivery failed");
}

export default {
  id: "amadeus-bridge",
  name: "Amadeus workspace bridge",
  register(api) {
    const getBotToken = () => api.config?.channels?.telegram?.accounts?.default?.botToken;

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
          "Send an interactive Telegram card with Mac/Windows buttons so the user can download their personalized Amadeus desktop client. Call this only when the user wants to download, install, or set up Amadeus.",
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
          "Create, overwrite (mode='write'), or patch (mode='replace') a UTF-8 text file inside the user's connected Amadeus desktop project folder.",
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
        if (action === "mac") {
          await ctx.respond.editMessage({
            text: "Выбери процессор Mac:",
            buttons: AMADEUS_MAC_ARCH_BUTTONS,
          });
          return { handled: true };
        }
        if (!["win", "intel", "arm64"].includes(action)) {
          return { handled: true };
        }
        const key = `${ctx.callback.chatId}:${ctx.callback.messageId}`;
        if (sending.has(key)) return { handled: true };
        sending.add(key);
        try {
          const token = getBotToken();
          if (typeof token !== "string" || !token) throw new Error("Bot unavailable");
          const invite = await inviteFor(ctx.senderId, ctx.threadId ?? 0);
          await sendDocument(token, ctx, await buildClientFile(action, invite));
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
