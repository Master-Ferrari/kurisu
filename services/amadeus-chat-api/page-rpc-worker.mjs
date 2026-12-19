import crypto from "node:crypto";
import vm from "node:vm";

const MAX_RESULT_BYTES = 256 * 1024;
const MAX_LOGS = 20;
const MAX_LOG_LEN = 240;
const INIT_TIMEOUT_MS = 600;

function writeMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function safeCloneJson(value) {
  const encoded = JSON.stringify(value === undefined ? null : value);
  if (encoded === undefined) return null;
  if (Buffer.byteLength(encoded, "utf8") > MAX_RESULT_BYTES) {
    throw Object.assign(new Error("ответ rpc превышает 256 кб"), { status: 413 });
  }
  return JSON.parse(encoded);
}

let dbReqSeq = 0;
const dbPending = new Map();

function dbCall(action, payload) {
  return new Promise((resolve, reject) => {
    const reqId = ++dbReqSeq;
    dbPending.set(reqId, { resolve, reject });
    writeMsg({ type: "db", reqId, action, ...payload });
  });
}

process.on("unhandledRejection", (err) => {
  const message = err instanceof Error ? err.message : String(err || "unhandled rejection");
  writeMsg({ type: "result", ok: false, status: 500, error: message, logs: [] });
  process.exit(0);
});

let started = false;
let lineBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  lineBuf += chunk;
  let nl;
  while ((nl = lineBuf.indexOf("\n")) !== -1) {
    const raw = lineBuf.slice(0, nl).trim();
    lineBuf = lineBuf.slice(nl + 1);
    if (!raw) continue;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      continue;
    }
    if (msg.type === "db_res" && dbPending.has(msg.reqId)) {
      const entry = dbPending.get(msg.reqId);
      dbPending.delete(msg.reqId);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(Object.assign(new Error(msg.error || "ошибка sqlite"), { status: msg.status || 400 }));
      continue;
    }
    if (msg.type === "init" && !started) {
      started = true;
      void runHandler(msg);
    }
  }
});

async function runHandler({ code, fn, args, ctx }) {
  const logs = [];
  const pushLog = (...parts) => {
    if (logs.length >= MAX_LOGS) return;
    const text = parts
      .map((p) => {
        if (typeof p === "string") return p;
        try { return JSON.stringify(p); } catch { return String(p); }
      })
      .join(" ")
      .slice(0, MAX_LOG_LEN);
    logs.push(text);
  };

  try {
    const exportsObj = Object.create(null);
    const rpcError = (message, status = 400) => {
      const s = Number.isInteger(Number(status)) ? Number(status) : 400;
      const clamped = s >= 400 && s < 500 ? s : 400;
      const err = new Error(String(message || "ошибка запроса"));
      err.status = clamped;
      err.isRpcError = true;
      return err;
    };

    const dbApi = Object.freeze({
      query: (sql, params = []) => dbCall("query", { sql, params }),
      all: async (sql, params = []) => (await dbCall("query", { sql, params })).rows || [],
      get: async (sql, params = []) => ((await dbCall("query", { sql, params })).rows || [])[0] ?? null,
      run: async (sql, params = []) => {
        const res = await dbCall("query", { sql, params });
        return { changes: Number(res.changes || 0), lastInsertRowid: res.lastInsertRowid ?? null };
      },
      batch: (statements) => dbCall("batch", { statements }),
      usage: () => dbCall("usage", {}),
    });

    const cryptoApi = Object.freeze({
      randomUUID: () => crypto.randomUUID(),
      randomHex: (bytes = 16) => {
        const n = Math.max(1, Math.min(64, Math.floor(Number(bytes) || 16)));
        return crypto.randomBytes(n).toString("hex");
      },
      sha256: (text) => crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex"),
    });

    const rpcCtx = Object.freeze({
      page: Object.freeze({ ...(ctx?.page || {}) }),
      user: Object.freeze({ ...(ctx?.user || {}) }),
      now: Number(ctx?.now || Date.now()),
      db: dbApi,
      crypto: cryptoApi,
    });

    const sandbox = Object.assign(Object.create(null), {
      exports: exportsObj,
      rpc: exportsObj,
      rpcError,
      console: Object.freeze({ log: pushLog, warn: pushLog, error: pushLog, info: pushLog }),
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      atob: globalThis.atob,
      btoa: globalThis.btoa,
      structuredClone: globalThis.structuredClone,
    });

    const vmContext = vm.createContext(sandbox, {
      name: "amadeus-page-rpc",
      codeGeneration: { strings: false, wasm: false },
    });

    const wrapped = `"use strict";\n${String(code || "")}\n`;
    const script = new vm.Script(wrapped, { filename: "amadeus-server.js" });
    script.runInContext(vmContext, { timeout: INIT_TIMEOUT_MS });

    if (typeof fn !== "string" || !Object.hasOwn(exportsObj, fn) || typeof exportsObj[fn] !== "function") {
      writeMsg({ type: "result", ok: false, status: 404, error: `rpc-функция "${String(fn || "")}" не найдена`, logs });
      process.exit(0);
      return;
    }

    const safeArgs = safeCloneJson(args ?? {});
    const rawResult = await Promise.resolve(exportsObj[fn](safeArgs, rpcCtx));
    const value = safeCloneJson(rawResult);
    writeMsg({ type: "result", ok: true, value, logs });
    process.exit(0);
  } catch (err) {
    const status =
      Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
        ? err.status
        : 400;
    const message = err instanceof Error ? err.message : String(err || "ошибка выполнения rpc");
    writeMsg({ type: "result", ok: false, status, error: message, logs });
    process.exit(0);
  }
}
