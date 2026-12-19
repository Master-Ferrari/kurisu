import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { pageDbExecute } from "./page-db.mjs";

const WORKER_SCRIPT = fileURLToPath(new URL("./page-rpc-worker.mjs", import.meta.url));
const DEFAULT_BWRAP = process.env.AMADEUS_BWRAP_BIN || "/usr/bin/bwrap";

const MAX_SERVER_CODE_BYTES = 256 * 1024;
const MAX_RPC_ARGS_BYTES = 128 * 1024;
const MAX_DB_CALLS_PER_RPC = 24;
const MAX_CONCURRENT_RPCS = 6;
const RPC_TIMEOUT_MS = 3500;
const FN_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

const SERVER_SCRIPT_RE =
  /<script\b[^>]*\btype\s*=\s*(?:"application\/amadeus-server"|'application\/amadeus-server'|application\/amadeus-server)(?=[\s>])[^>]*>([\s\S]*?)<\/script>/gi;

let runningRpcs = 0;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

export function extractServerCode(html) {
  const src = String(html || "");
  const blocks = [];
  const strippedHtml = src.replace(SERVER_SCRIPT_RE, (_, body) => {
    blocks.push(String(body || ""));
    return "";
  });
  const code = blocks.join("\n;\n").trim();
  return {
    hasServer: blocks.length > 0 && code.length > 0,
    code,
    strippedHtml,
  };
}

export function transformServerExports(code) {
  let out = String(code || "");
  out = out.replace(
    /(^|[\n;])[ \t]*export[ \t]+async[ \t]+function[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*\(/g,
    "$1exports.$2 = async function $2("
  );
  out = out.replace(
    /(^|[\n;])[ \t]*export[ \t]+function[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*\(/g,
    "$1exports.$2 = function $2("
  );
  out = out.replace(
    /(^|[\n;])[ \t]*export[ \t]+(?:const|let|var)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*=/g,
    "$1const $2 = exports.$2 ="
  );
  return out;
}

export function extractExportedFnNames(code) {
  const names = new Set();
  const src = String(code || "");
  for (const m of src.matchAll(
    /(?:^|[\n;])[ \t]*export[ \t]+(?:async[ \t]+function|function|const|let|var)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)/g
  )) {
    names.add(m[1]);
  }
  for (const m of src.matchAll(/\b(?:exports|rpc)\.([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*=/g)) {
    names.add(m[1]);
  }
  return [...names];
}

export function validateServerCode(rawCode) {
  const code = String(rawCode || "").trim();
  if (!code) return { valid: true, transformed: "", functions: [] };
  if (Buffer.byteLength(code, "utf8") > MAX_SERVER_CODE_BYTES) {
    fail(413, "размер блока <script type=\"application/amadeus-server\"> превышает 256 кб");
  }
  if (/\bexport[ \t]+default\b/.test(code)) {
    fail(
      400,
      "в <script type=\"application/amadeus-server\"> используйте именованные экспорты (export async function name(...) или rpc.name = ...)"
    );
  }
  const transformed = transformServerExports(code);
  try {
    new vm.Script(`"use strict";\n${transformed}\n`, { filename: "amadeus-server.js" });
  } catch (err) {
    fail(400, `синтаксическая ошибка в amadeus-server: ${err.message}`);
  }
  return {
    valid: true,
    transformed,
    functions: extractExportedFnNames(code),
  };
}

function buildBwrapArgs({ bwrapBin, nodeBin }) {
  const nodeRoot = path.dirname(path.dirname(nodeBin));
  const args = [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--ro-bind", "/usr", "/usr",
  ];
  if (fs.existsSync("/lib")) args.push("--ro-bind", "/lib", "/lib");
  if (fs.existsSync("/lib64")) args.push("--ro-bind", "/lib64", "/lib64");
  if (fs.existsSync("/etc/localtime")) args.push("--ro-bind", "/etc/localtime", "/etc/localtime");
  args.push(
    "--ro-bind", nodeRoot, "/opt/node",
    "--ro-bind", WORKER_SCRIPT, "/worker/page-rpc-worker.mjs",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--chdir", "/tmp",
    "--",
    "/opt/node/bin/node",
    "--permission",
    "--allow-fs-read=/worker/page-rpc-worker.mjs",
    "--max-old-space-size=32",
    "/worker/page-rpc-worker.mjs"
  );
  return { cmd: bwrapBin, args };
}

export async function runPageRpc({
  code,
  fn,
  args = {},
  page,
  user,
  pagesDbRoot = null,
  sqlEnabled = false,
  now = Date.now(),
  bwrapBin = DEFAULT_BWRAP,
  nodeBin = process.execPath,
}) {
  if (!FN_NAME_RE.test(String(fn || ""))) {
    fail(400, "неверное имя rpc-функции");
  }
  const encodedArgs = JSON.stringify(args ?? {});
  if (Buffer.byteLength(encodedArgs || "", "utf8") > MAX_RPC_ARGS_BYTES) {
    fail(413, "размер аргументов rpc превышает 128 кб");
  }
  const { transformed } = validateServerCode(code);
  if (!transformed) {
    fail(404, "на этой странице нет серверного блока amadeus-server");
  }
  if (!fs.existsSync(bwrapBin)) {
    fail(503, "песочница bwrap недоступна на сервере");
  }
  if (runningRpcs >= MAX_CONCURRENT_RPCS) {
    fail(429, "сервер занят выполнением rpc, повторите запрос");
  }

  runningRpcs++;
  try {
    return await new Promise((resolve, reject) => {
      const { cmd, args: spawnArgs } = buildBwrapArgs({ bwrapBin, nodeBin });
      const child = spawn(cmd, spawnArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { LANG: "C.UTF-8" },
      });

      let settled = false;
      let dbCalls = 0;
      let outBuf = "";
      let errText = "";

      const finish = (err, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { child.kill("SIGKILL"); } catch {}
        if (err) reject(err);
        else resolve(value);
      };

      const timer = setTimeout(() => {
        finish(Object.assign(new Error("превышено время выполнения rpc (3.5с)"), { status: 504 }));
      }, RPC_TIMEOUT_MS);

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d) => {
        if (errText.length < 2048) errText += d;
      });

      child.stdin.on("error", () => {});

      const sendToWorker = (obj) => {
        if (settled || child.stdin.destroyed || !child.stdin.writable) return;
        try {
          child.stdin.write(JSON.stringify(obj) + "\n");
        } catch {}
      };

      const handleDbMessage = async (msg) => {
        if (!sqlEnabled) {
          return sendToWorker({
            type: "db_res",
            reqId: msg.reqId,
            ok: false,
            status: 403,
            error: "sqlite отключён для этой страницы",
          });
        }
        if (!pagesDbRoot) {
          return sendToWorker({
            type: "db_res",
            reqId: msg.reqId,
            ok: false,
            status: 503,
            error: "хранилище sqlite не настроено",
          });
        }
        if (++dbCalls > MAX_DB_CALLS_PER_RPC) {
          return sendToWorker({
            type: "db_res",
            reqId: msg.reqId,
            ok: false,
            status: 429,
            error: `превышен лимит в ${MAX_DB_CALLS_PER_RPC} обращений к sqlite за один rpc`,
          });
        }
        try {
          const result = await pageDbExecute(pagesDbRoot, {
            owner: page.owner,
            pageId: page.id,
            mode: "ddl",
            action: msg.action === "batch" ? "batch" : msg.action === "usage" ? "usage" : "query",
            sql: msg.sql,
            params: msg.params || [],
            statements: msg.statements,
            user: {
              id: user?.userId || null,
              username: user?.username || null,
              isOwner: Boolean(user?.isOwner),
              isApproved: Boolean(user?.isApproved),
            },
          });
          sendToWorker({ type: "db_res", reqId: msg.reqId, ok: true, result });
        } catch (err) {
          sendToWorker({
            type: "db_res",
            reqId: msg.reqId,
            ok: false,
            status: err?.status || 400,
            error: err?.message || "ошибка sqlite",
          });
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        outBuf += chunk;
        if (outBuf.length > 512 * 1024) {
          finish(Object.assign(new Error("превышен лимит вывода rpc"), { status: 413 }));
          return;
        }
        let nl;
        while ((nl = outBuf.indexOf("\n")) !== -1) {
          const line = outBuf.slice(0, nl).trim();
          outBuf = outBuf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.type === "db") {
            void handleDbMessage(msg);
          } else if (msg.type === "result") {
            if (msg.ok) {
              finish(null, { ok: true, result: msg.value, logs: Array.isArray(msg.logs) ? msg.logs : [] });
            } else {
              const err = Object.assign(new Error(msg.error || "ошибка rpc"), {
                status: msg.status || 400,
                logs: Array.isArray(msg.logs) ? msg.logs : [],
              });
              finish(err);
            }
          }
        }
      });

      child.on("error", (err) => {
        finish(Object.assign(new Error(`не удалось запустить rpc-песочницу: ${err.message}`), { status: 503 }));
      });

      child.on("close", (codeExit) => {
        if (!settled) {
          const hint = errText.trim().split("\n")[0] || `code ${codeExit}`;
          finish(Object.assign(new Error(`rpc-воркер завершился аварийно (${hint})`), { status: 503 }));
        }
      });

      sendToWorker({
        type: "init",
        code: transformed,
        fn,
        args: args ?? {},
        ctx: {
          page: { id: page.id, slug: page.slug, title: page.title || page.slug },
          user: {
            loggedIn: Boolean(user?.loggedIn),
            userId: user?.userId || null,
            username: user?.username || null,
            isOwner: Boolean(user?.isOwner),
            isApproved: Boolean(user?.isApproved),
          },
          now,
        },
      });
    });
  } finally {
    runningRpcs--;
  }
}
