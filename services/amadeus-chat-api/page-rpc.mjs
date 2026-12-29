import { spawn } from "node:child_process";
import crypto from "node:crypto";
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
const MAX_SHARED_BATCH = 32;
const MAX_SHARED_ACTION_ARGS_BYTES = 32 * 1024;
const CLIENT_CLOCK_SKEW_MS = 10_000;
const RPC_TIMEOUT_MS = 3500;
const FN_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
const ACTION_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

const SERVER_SCRIPT_RE =
  /<script\b[^>]*\btype\s*=\s*(?:"application\/amadeus-server"|'application\/amadeus-server'|application\/amadeus-server)(?=[\s>])[^>]*>([\s\S]*?)<\/script>/gi;

const SHARED_SCRIPT_RE =
  /<script\b[^>]*\btype\s*=\s*(?:"application\/amadeus-shared"|'application\/amadeus-shared'|application\/amadeus-shared)(?=[\s>])[^>]*>([\s\S]*?)<\/script>/gi;

let runningRpcs = 0;
const pageSyncLocks = new Map();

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

export function extractSharedCode(html) {
  const src = String(html || "");
  const blocks = [];
  src.replace(SHARED_SCRIPT_RE, (_, body) => {
    blocks.push(String(body || ""));
    return "";
  });
  const code = blocks.join("\n;\n").trim();
  return {
    hasShared: blocks.length > 0 && code.length > 0,
    code,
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
  for (const m of src.matchAll(/\b(?:exports|rpc|shared)\.([A-Za-z_$][A-Za-z0-9_$]*)[ \t]*=/g)) {
    names.add(m[1]);
  }
  return [...names];
}

export function validateServerCode(rawCode, label = "amadeus-server") {
  const code = String(rawCode || "").trim();
  if (!code) return { valid: true, transformed: "", functions: [] };
  if (Buffer.byteLength(code, "utf8") > MAX_SERVER_CODE_BYTES) {
    fail(413, `размер блока <script type="application/${label}"> превышает 256 кб`);
  }
  if (/\bexport[ \t]+default\b/.test(code)) {
    fail(
      400,
      `в <script type="application/${label}"> используйте именованные экспорты (export function name(...) или exports.name = ...)`
    );
  }
  const transformed = transformServerExports(code);
  try {
    new vm.Script(`"use strict";\n${transformed}\n`, { filename: `${label}.js` });
  } catch (err) {
    fail(400, `синтаксическая ошибка в ${label}: ${err.message}`);
  }
  const allNames = extractExportedFnNames(code);
  const functions = label === "amadeus-shared"
    ? allNames.filter((n) => n !== "initialState")
    : allNames;
  return {
    valid: true,
    transformed,
    functions,
  };
}

export function validateSharedCode(rawCode) {
  return validateServerCode(rawCode, "amadeus-shared");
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

async function runBwrapWorker(initPayload, { onDb = null, bwrapBin = DEFAULT_BWRAP, nodeBin = process.execPath } = {}) {
  if (!fs.existsSync(bwrapBin)) {
    fail(503, "песочница bwrap недоступна на сервере");
  }
  if (runningRpcs >= MAX_CONCURRENT_RPCS) {
    fail(429, "сервер занят выполнением, повторите запрос");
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
        finish(Object.assign(new Error("превышено время выполнения в песочнице (3.5с)"), { status: 504 }));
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

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        outBuf += chunk;
        if (outBuf.length > 768 * 1024) {
          finish(Object.assign(new Error("превышен лимит вывода песочницы"), { status: 413 }));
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
            if (onDb) {
              void onDb(msg, sendToWorker);
            } else {
              sendToWorker({ type: "db_res", reqId: msg.reqId, ok: false, status: 403, error: "прямой sqlite недоступен в shared-редьюсере" });
            }
          } else if (msg.type === "result") {
            if (msg.ok) {
              finish(null, { ok: true, result: msg.value, logs: Array.isArray(msg.logs) ? msg.logs : [] });
            } else {
              const err = Object.assign(new Error(msg.error || "ошибка выполнения"), {
                status: msg.status || 400,
                logs: Array.isArray(msg.logs) ? msg.logs : [],
              });
              finish(err);
            }
          }
        }
      });

      child.on("error", (err) => {
        finish(Object.assign(new Error(`не удалось запустить песочницу: ${err.message}`), { status: 503 }));
      });
      child.on("close", (codeExit) => {
        if (!settled) {
          const hint = errText.trim().split("\n")[0] || `code ${codeExit}`;
          finish(Object.assign(new Error(`воркер завершился аварийно (${hint})`), { status: 503 }));
        }
      });

      sendToWorker({ type: "init", ...initPayload });
    });
  } finally {
    runningRpcs--;
  }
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

  let dbCalls = 0;
  return await runBwrapWorker(
    {
      mode: "rpc",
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
    },
    {
      bwrapBin,
      nodeBin,
      onDb: async (msg, sendToWorker) => {
        if (!sqlEnabled) {
          return sendToWorker({ type: "db_res", reqId: msg.reqId, ok: false, status: 403, error: "sqlite отключён для этой страницы" });
        }
        if (!pagesDbRoot) {
          return sendToWorker({ type: "db_res", reqId: msg.reqId, ok: false, status: 503, error: "хранилище sqlite не настроено" });
        }
        if (++dbCalls > MAX_DB_CALLS_PER_RPC) {
          return sendToWorker({ type: "db_res", reqId: msg.reqId, ok: false, status: 429, error: `превышен лимит в ${MAX_DB_CALLS_PER_RPC} обращений к sqlite за один rpc` });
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
            allowSharedTables: true,
            user: {
              id: user?.userId || null,
              username: user?.username || null,
              isOwner: Boolean(user?.isOwner),
              isApproved: Boolean(user?.isApproved),
            },
          });
          sendToWorker({ type: "db_res", reqId: msg.reqId, ok: true, result });
        } catch (err) {
          sendToWorker({ type: "db_res", reqId: msg.reqId, ok: false, status: err?.status || 400, error: err?.message || "ошибка sqlite" });
        }
      },
    }
  );
}

async function withPageSyncLock(pageId, fn) {
  const prev = pageSyncLocks.get(pageId) || Promise.resolve();
  let release;
  const next = new Promise((r) => { release = r; });
  const tail = prev.then(() => next);
  pageSyncLocks.set(pageId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (pageSyncLocks.get(pageId) === tail) pageSyncLocks.delete(pageId);
  }
}

const SHARED_SCHEMA_STATEMENTS = [
  {
    sql: `CREATE TABLE IF NOT EXISTS _amadeus_shared_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      rev INTEGER NOT NULL DEFAULT 0,
      sync_seed TEXT NOT NULL,
      state_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS _amadeus_shared_acks (
      action_id TEXT PRIMARY KEY,
      user_id TEXT,
      applied_at INTEGER NOT NULL
    )`,
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS _amadeus_shared_clocks (
      user_id TEXT PRIMARY KEY,
      last_ts INTEGER NOT NULL
    )`,
  },
];

async function ensureSharedStateRow({ transformed, page, pagesDbRoot, now, bwrapBin, nodeBin }) {
  const res = await pageDbExecute(pagesDbRoot, {
    owner: page.owner,
    pageId: page.id,
    mode: "ddl",
    action: "batch",
    allowSharedTables: true,
    statements: [
      ...SHARED_SCHEMA_STATEMENTS,
      { sql: "SELECT rev, sync_seed, state_json, updated_at FROM _amadeus_shared_state WHERE id = 1" },
    ],
  });
  const existing = res.results?.[res.results.length - 1]?.rows?.[0];
  if (existing) {
    return {
      rev: Number(existing.rev || 0),
      syncSeed: String(existing.sync_seed || ""),
      state: JSON.parse(existing.state_json || "{}"),
      updatedAt: Number(existing.updated_at || 0),
    };
  }
  const initRun = await runBwrapWorker(
    { mode: "shared_init", code: transformed },
    { bwrapBin, nodeBin }
  );
  const initialState = initRun.result?.initialState ?? {};
  const syncSeed = crypto.randomBytes(12).toString("hex");
  await pageDbExecute(pagesDbRoot, {
    owner: page.owner,
    pageId: page.id,
    mode: "ddl",
    action: "query",
    allowSharedTables: true,
    sql: "INSERT OR IGNORE INTO _amadeus_shared_state (id, rev, sync_seed, state_json, updated_at) VALUES (1, 0, ?, ?, ?)",
    params: [syncSeed, JSON.stringify(initialState), now],
  });
  return { rev: 0, syncSeed, state: initialState, updatedAt: now };
}

export async function loadSharedState({
  code,
  page,
  pagesDbRoot,
  now = Date.now(),
  bwrapBin = DEFAULT_BWRAP,
  nodeBin = process.execPath,
}) {
  if (!pagesDbRoot) fail(503, "хранилище sqlite не настроено");
  const { transformed } = validateSharedCode(code);
  if (!transformed) fail(404, "на этой странице нет блока <script type=\"application/amadeus-shared\">");
  return await withPageSyncLock(page.id, async () => {
    const row = await ensureSharedStateRow({ transformed, page, pagesDbRoot, now, bwrapBin, nodeBin });
    return {
      ok: true,
      rev: row.rev,
      state: row.state,
      syncSeed: row.syncSeed,
      serverNow: now,
    };
  });
}

export async function applySharedBatch({
  code,
  actions = [],
  page,
  user,
  pagesDbRoot,
  now = Date.now(),
  bwrapBin = DEFAULT_BWRAP,
  nodeBin = process.execPath,
}) {
  if (!pagesDbRoot) fail(503, "хранилище sqlite не настроено");
  const { transformed } = validateSharedCode(code);
  if (!transformed) fail(404, "на этой странице нет блока <script type=\"application/amadeus-shared\">");
  if (!Array.isArray(actions) || actions.length > MAX_SHARED_BATCH) {
    fail(400, `пакет sync должен содержать от 0 до ${MAX_SHARED_BATCH} действий`);
  }

  return await withPageSyncLock(page.id, async () => {
    const current = await ensureSharedStateRow({ transformed, page, pagesDbRoot, now, bwrapBin, nodeBin });
    if (!actions.length) {
      return {
        ok: true,
        rev: current.rev,
        state: current.state,
        acks: [],
        syncSeed: current.syncSeed,
        serverNow: now,
        logs: [],
      };
    }

    const authedUserId = user?.userId ? String(user.userId) : null;
    const userKey = authedUserId || "anon";
    const validIds = [];
    for (const a of actions) {
      if (a && typeof a.id === "string" && ACTION_ID_RE.test(a.id)) validIds.push(a.id);
    }

    const preQueries = [];
    if (authedUserId) {
      preQueries.push({
        sql: "SELECT last_ts FROM _amadeus_shared_clocks WHERE user_id = ?",
        params: [authedUserId],
      });
    }
    if (validIds.length) {
      const ph = validIds.map(() => "?").join(",");
      preQueries.push({
        sql: `SELECT action_id FROM _amadeus_shared_acks WHERE action_id IN (${ph})`,
        params: validIds,
      });
    }
    const preRes = preQueries.length
      ? await pageDbExecute(pagesDbRoot, {
          owner: page.owner,
          pageId: page.id,
          mode: "ddl",
          action: "batch",
          allowSharedTables: true,
          statements: preQueries,
        })
      : { results: [] };
    let lastUserTs = authedUserId ? Number(preRes.results?.[0]?.rows?.[0]?.last_ts || 0) : 0;
    const ackRowsIdx = authedUserId ? 1 : 0;
    const seenAckIds = new Set(
      (validIds.length ? preRes.results?.[ackRowsIdx]?.rows || [] : []).map((r) => String(r.action_id))
    );

    const preAcks = new Map();
    const toRun = [];
    const batchSeen = new Set();

    for (let i = 0; i < actions.length; i++) {
      const raw = actions[i] || {};
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      const fn = typeof raw.fn === "string" ? raw.fn.trim() : "";
      if (!ACTION_ID_RE.test(id)) {
        preAcks.set(i, { id: id || `idx_${i}`, ok: false, status: 400, error: "неверный id действия" });
        continue;
      }
      if (seenAckIds.has(id) || batchSeen.has(id)) {
        preAcks.set(i, { id, ok: true, duplicate: true });
        continue;
      }
      batchSeen.add(id);

      if (!FN_NAME_RE.test(fn) || fn === "initialState") {
        preAcks.set(i, { id, ok: false, status: 400, error: "неверное имя shared-функции" });
        continue;
      }
      const argsJson = JSON.stringify(raw.args ?? {});
      if (Buffer.byteLength(argsJson || "", "utf8") > MAX_SHARED_ACTION_ARGS_BYTES) {
        preAcks.set(i, { id, ok: false, status: 413, error: "размер аргументов действия превышает 32 кб" });
        continue;
      }

      const clientNow = raw.clientNow !== undefined && raw.clientNow !== null ? Number(raw.clientNow) : now;
      if (!Number.isFinite(clientNow) || Math.abs(clientNow - now) > CLIENT_CLOCK_SKEW_MS) {
        preAcks.set(i, { id, ok: false, status: 400, error: "время клиента расходится с сервером более чем на 10с" });
        continue;
      }
      let actionNow;
      if (authedUserId) {
        if (clientNow < lastUserTs) {
          preAcks.set(i, { id, ok: false, status: 400, error: "нарушена монотонность времени клиента" });
          continue;
        }
        lastUserTs = Math.floor(clientNow);
        actionNow = lastUserTs;
      } else {
        actionNow = Math.floor(now);
      }
      toRun.push({ idx: i, id, fn, args: raw.args ?? {}, now: actionNow });
    }

    let nextState = current.state;
    let logs = [];
    const appliedIds = [];
    let maxAppliedTs = 0;
    const workerAckById = new Map();

    if (toRun.length) {
      const workerRes = await runBwrapWorker(
        {
          mode: "shared_batch",
          code: transformed,
          state: current.state,
          syncSeed: current.syncSeed,
          actions: toRun.map(({ id, fn, args, now: actionNow }) => ({ id, fn, args, now: actionNow })),
          ctx: {
            page: { id: page.id, slug: page.slug, title: page.title || page.slug },
            user: {
              loggedIn: Boolean(user?.loggedIn),
              userId: user?.userId || null,
              username: user?.username || null,
              isOwner: Boolean(user?.isOwner),
              isApproved: Boolean(user?.isApproved),
            },
          },
        },
        { bwrapBin, nodeBin }
      );
      nextState = workerRes.result?.state ?? current.state;
      logs = workerRes.logs || [];
      const acksArr = Array.isArray(workerRes.result?.acks) ? workerRes.result.acks : [];
      for (const a of acksArr) {
        workerAckById.set(a.id, a);
      }
      for (const item of toRun) {
        const a = workerAckById.get(item.id);
        if (a?.ok) {
          appliedIds.push(item.id);
          if (item.now > maxAppliedTs) maxAppliedTs = item.now;
        }
      }
    }

    let nextRev = current.rev;
    if (appliedIds.length) {
      nextRev = current.rev + appliedIds.length;
      const commitStatements = [
        {
          sql: "UPDATE _amadeus_shared_state SET rev = ?, state_json = ?, updated_at = ? WHERE id = 1",
          params: [nextRev, JSON.stringify(nextState), now],
        },
        ...appliedIds.map((aid) => ({
          sql: "INSERT OR IGNORE INTO _amadeus_shared_acks (action_id, user_id, applied_at) VALUES (?, ?, ?)",
          params: [aid, userKey, now],
        })),
      ];
      if (authedUserId && maxAppliedTs > 0) {
        commitStatements.push({
          sql: `INSERT INTO _amadeus_shared_clocks (user_id, last_ts) VALUES (?, ?)
                ON CONFLICT(user_id) DO UPDATE SET last_ts = MAX(last_ts, excluded.last_ts)`,
          params: [authedUserId, maxAppliedTs],
        });
      }
      commitStatements.push({
        sql: `DELETE FROM _amadeus_shared_acks WHERE action_id NOT IN (
          SELECT action_id FROM _amadeus_shared_acks ORDER BY applied_at DESC LIMIT 2000
        )`,
      });
      await pageDbExecute(pagesDbRoot, {
        owner: page.owner,
        pageId: page.id,
        mode: "ddl",
        action: "batch",
        allowSharedTables: true,
        statements: commitStatements,
      });
    }

    const acks = actions.map((raw, i) => {
      if (preAcks.has(i)) return preAcks.get(i);
      const id = String(raw?.id || "");
      return workerAckById.get(id) || { id, ok: false, status: 500, error: "действие не обработано" };
    });

    return {
      ok: true,
      rev: nextRev,
      state: nextState,
      acks,
      syncSeed: current.syncSeed,
      serverNow: now,
      logs,
    };
  });
}
