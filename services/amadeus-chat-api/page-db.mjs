import { execFile } from "node:child_process";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("./page-sqlite.py", import.meta.url));
const MiB = 1024 ** 2;
const PAGE_ID_RE = /^[a-z0-9]{8,32}$/;
const DEFAULT_PAGE_LIMIT = 64 * MiB;
const DEFAULT_TOTAL_LIMIT = 512 * MiB;

const queues = new Map();
let running = 0;

function fail(message, status = 400, usage) {
  throw Object.assign(new Error(message), { status, usage });
}

function validateStatement(stmt) {
  if (!stmt || typeof stmt !== "object") fail("неверный SQL-запрос");
  const { sql, params = [] } = stmt;
  if (typeof sql !== "string" || !sql.trim() || sql.length > 65536 || sql.includes("\0")) {
    fail("неверный SQL-запрос");
  }
  if (
    !Array.isArray(params) ||
    params.length > 512 ||
    params.some((p) => p !== null && !["string", "number", "boolean"].includes(typeof p))
  ) {
    fail("неверные параметры SQL");
  }
  return { sql, params };
}

function runWorker(file, bytes, mode, request, allowSharedTables = false) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/usr/bin/python3",
      ["-ISB", worker, file, String(bytes), mode, allowSharedTables ? "1" : "0"],
      {
        timeout: 6000,
        killSignal: "SIGKILL",
        maxBuffer: 5 * MiB,
        env: { LANG: "C.UTF-8" },
      },
      (err, stdout) => {
        if (!err) {
          try {
            return resolve(JSON.parse(stdout));
          } catch {}
        }
        reject(
          Object.assign(
            new Error("не удалось выполнить SQL за отведённое время или память"),
            { status: 503 }
          )
        );
      }
    );
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(request));
  });
}

async function inspect(file) {
  try {
    const st = await stat(file, { bigint: true });
    return { bytes: Number(st.size), revision: String(st.mtimeNs) };
  } catch (err) {
    if (err.code === "ENOENT") return { bytes: 0, revision: "0" };
    throw err;
  }
}

export async function pageDbInspect(root, owner, pageId) {
  if (!root || !PAGE_ID_RE.test(String(pageId || ""))) return { bytes: 0, revision: "0" };
  return inspect(path.join(root, String(owner), `${pageId}.sqlite`));
}

export async function pageDbDelete(root, owner, pageId) {
  if (!root || !PAGE_ID_RE.test(String(pageId || ""))) return;
  const base = path.join(root, String(owner), `${pageId}.sqlite`);
  const activeQueue = queues.get(base);
  if (activeQueue?.tail) {
    await activeQueue.tail.catch(() => {});
  }
  await Promise.all([
    rm(base, { force: true }).catch(() => {}),
    rm(`${base}-wal`, { force: true }).catch(() => {}),
    rm(`${base}-shm`, { force: true }).catch(() => {}),
    rm(`${base}-journal`, { force: true }).catch(() => {}),
  ]);
}

export async function pageDbExecute(
  root,
  {
    owner,
    pageId,
    mode = "ro",
    action = "query",
    sql = "",
    params = [],
    statements = null,
    user = null,
    allowSharedTables = false,
    limit = DEFAULT_PAGE_LIMIT,
    totalLimit = DEFAULT_TOTAL_LIMIT,
  } = {}
) {
  if (!root || !owner || !PAGE_ID_RE.test(String(pageId || ""))) {
    fail("неверный идентификатор страницы", 400);
  }
  if (!["ro", "dml", "ddl"].includes(mode)) {
    fail("неверный режим доступа к базе", 400);
  }

  let payload = null;
  if (action === "query") {
    payload = validateStatement({ sql, params });
  } else if (action === "batch") {
    if (!Array.isArray(statements) || !statements.length || statements.length > 32) {
      fail("пакет SQL должен содержать от 1 до 32 запросов");
    }
    payload = { statements: statements.map(validateStatement) };
  } else if (action !== "usage") {
    fail("неизвестная операция SQL");
  }

  const dir = path.join(root, String(owner));
  const fileName = `${pageId}.sqlite`;
  const file = path.join(dir, fileName);

  const queue = queues.get(file) || { tail: Promise.resolve(), pending: 0 };
  if (queue.pending >= 32) fail("слишком много одновременных запросов к базе", 429);
  queues.set(file, queue);
  queue.pending++;
  const previous = queue.tail;
  let release;
  queue.tail = new Promise((resolve) => {
    release = resolve;
  });
  await previous;

  try {
    if (mode !== "ro") {
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
    let entries = [];
    try {
      entries = (await readdir(dir)).filter((name) => name.endsWith(".sqlite"));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    let other = 0;
    for (const name of entries) {
      if (name !== fileName) {
        other += (await inspect(path.join(dir, name))).bytes;
      }
    }
    const usage = async () => {
      const { bytes, revision } = await inspect(file);
      return { bytes, revision, limit, totalBytes: other + bytes, totalLimit };
    };

    if (action === "usage") {
      return { usage: await usage() };
    }

    if (mode !== "ro" && !entries.includes(fileName) && (entries.length >= 256 || totalLimit - other < 8192)) {
      fail("нет места для новой базы страницы", 507, await usage());
    }
    if (running >= 6) fail("сервер занят, повторите запрос", 429);
    running++;
    let result;
    try {
      const maxBytes = Math.max(8192, Math.min(limit, totalLimit - other));
      const userCtx = {
        id: user?.id ? String(user.id) : null,
        username: user?.username ? String(user.username).replace(/^@+/, "").toLowerCase() : null,
        isOwner: Boolean(user?.isOwner),
        isApproved: Boolean(user?.isApproved),
      };
      result = await runWorker(file, maxBytes, mode, { ...payload, user: userCtx }, Boolean(allowSharedTables));
    } finally {
      running--;
    }
    const current = await usage();
    if (result?.full) fail("недостаточно места в базе страницы", 507, current);
    if (result?.error) fail(result.error, result.error.includes("недостаточно прав") ? 403 : 400, current);
    if (action === "batch") {
      return { results: result.results || [], usage: current };
    }
    return {
      rows: result.rows || [],
      changes: Number(result.changes || 0),
      lastInsertRowid: result.lastInsertRowid ?? null,
      usage: current,
    };
  } finally {
    release();
    if (!--queue.pending) queues.delete(file);
  }
}
