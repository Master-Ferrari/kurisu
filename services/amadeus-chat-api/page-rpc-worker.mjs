import crypto from "node:crypto";
import vm from "node:vm";

const MAX_RESULT_BYTES = 512 * 1024;
const MAX_LOGS = 20;
const MAX_LOG_LEN = 240;
const INIT_TIMEOUT_MS = 600;

function writeMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function stripProtoReviver(key, val) {
  return key === "__proto__" ? undefined : val;
}

function safeCloneJson(value, maxBytes = MAX_RESULT_BYTES) {
  const encoded = JSON.stringify(value === undefined ? null : value);
  if (encoded === undefined) return null;
  if (Buffer.byteLength(encoded, "utf8") > maxBytes) {
    throw Object.assign(new Error(`размер данных превышает ${Math.round(maxBytes / 1024)} кб`), { status: 413 });
  }
  return JSON.parse(encoded, stripProtoReviver);
}

// Deterministic 32-bit FNV-1a + Mulberry32 PRNG (identical bit-for-bit in browser & worker)
function makeActionRng(seedStr, actionId) {
  const input = String(seedStr || "") + ":" + String(actionId || "");
  let h = 2166136261 >>> 0;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let a = h >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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
      msg = JSON.parse(raw, stripProtoReviver);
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
      void runWorker(msg);
    }
  }
});

function createSandbox(logs) {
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

  const exportsObj = Object.create(null);
  const rpcError = (message, status = 400) => {
    const s = Number.isInteger(Number(status)) ? Number(status) : 400;
    const clamped = s >= 400 && s < 500 ? s : 400;
    const err = new Error(String(message || "ошибка запроса"));
    err.status = clamped;
    err.isRpcError = true;
    return err;
  };

  const sandbox = Object.assign(Object.create(null), {
    exports: exportsObj,
    rpc: exportsObj,
    shared: exportsObj,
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
    name: "amadeus-page-worker",
    codeGeneration: { strings: false, wasm: false },
  });

  return { exportsObj, vmContext };
}

async function runWorker(msg) {
  const mode = String(msg.mode || "rpc");
  const logs = [];
  try {
    const { exportsObj, vmContext } = createSandbox(logs);
    const wrapped = `"use strict";\n${String(msg.code || "")}\n`;
    const script = new vm.Script(wrapped, { filename: mode === "rpc" ? "amadeus-server.js" : "amadeus-shared.js" });
    script.runInContext(vmContext, { timeout: INIT_TIMEOUT_MS });

    if (mode === "shared_init") {
      const rawInit = Object.hasOwn(exportsObj, "initialState") ? exportsObj.initialState : {};
      const resolved = typeof rawInit === "function" ? await Promise.resolve(rawInit()) : rawInit;
      const initialState = safeCloneJson(resolved ?? {}, MAX_RESULT_BYTES);
      writeMsg({ type: "result", ok: true, value: { initialState }, logs });
      process.exit(0);
      return;
    }

    if (mode === "shared_batch") {
      let state = safeCloneJson(msg.state ?? {}, MAX_RESULT_BYTES);
      const actions = Array.isArray(msg.actions) ? msg.actions : [];
      const acks = [];
      const pageObj = Object.freeze({ ...(msg.ctx?.page || {}) });
      const userObj = Object.freeze({ ...(msg.ctx?.user || {}) });
      const syncSeed = String(msg.syncSeed || "");

      for (const action of actions) {
        const fnName = String(action?.fn || "");
        if (
          !fnName ||
          fnName === "initialState" ||
          !Object.hasOwn(exportsObj, fnName) ||
          typeof exportsObj[fnName] !== "function"
        ) {
          acks.push({ id: action?.id, ok: false, status: 404, error: `shared-действие "${fnName}" не найдено` });
          continue;
        }
        try {
          const stateCopy = safeCloneJson(state, MAX_RESULT_BYTES);
          const safeArgs = safeCloneJson(action.args ?? {}, 64 * 1024);
          const actionCtx = Object.freeze({
            page: pageObj,
            user: userObj,
            now: Number(action.now || Date.now()),
            rand: makeActionRng(syncSeed, action.id),
          });
          const next = await Promise.resolve(exportsObj[fnName](stateCopy, safeArgs, actionCtx));
          if (next === undefined) {
            throw Object.assign(new Error("shared-функция должна вернуть новый state"), { status: 400 });
          }
          state = safeCloneJson(next, MAX_RESULT_BYTES);
          acks.push({ id: action.id, ok: true });
        } catch (err) {
          const status =
            Number.isInteger(err?.status) && err.status >= 400 && err.status < 500
              ? err.status
              : 400;
          acks.push({
            id: action?.id,
            ok: false,
            status,
            error: err instanceof Error ? err.message : String(err || "ошибка выполнения"),
          });
        }
      }

      writeMsg({ type: "result", ok: true, value: { state, acks }, logs });
      process.exit(0);
      return;
    }

    // Default: server RPC mode
    const { fn, args, ctx } = msg;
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

    if (typeof fn !== "string" || !Object.hasOwn(exportsObj, fn) || typeof exportsObj[fn] !== "function") {
      writeMsg({ type: "result", ok: false, status: 404, error: `rpc-функция "${String(fn || "")}" не найдена`, logs });
      process.exit(0);
      return;
    }

    const safeArgs = safeCloneJson(args ?? {}, 128 * 1024);
    const rawResult = await Promise.resolve(exportsObj[fn](safeArgs, rpcCtx));
    const value = safeCloneJson(rawResult, 256 * 1024);
    writeMsg({ type: "result", ok: true, value, logs });
    process.exit(0);
  } catch (err) {
    const status =
      Number.isInteger(err?.status) && err.status >= 400 && err.status < 600
        ? err.status
        : 400;
    const message = err instanceof Error ? err.message : String(err || "ошибка выполнения");
    writeMsg({ type: "result", ok: false, status, error: message, logs });
    process.exit(0);
  }
}
