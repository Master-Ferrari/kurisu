import crypto from "node:crypto";

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

export function pageOptions({ offset = 0, limit = 500, revision } = {}) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500 ||
      (revision !== undefined && (typeof revision !== "string" || !revision || revision.length > 256))) {
    fail(400, "некорректные параметры страницы каталога");
  }
  return { offset, limit, revision };
}

export function pcDirectoryPage(dirents, args) {
  const { offset, limit, revision } = pageOptions(args);
  dirents.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) ||
    a.name.localeCompare(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const hash = crypto.createHash("sha256");
  for (const d of dirents) hash.update((d.isDirectory() ? "d" : d.isFile() ? "f" : "o") + d.name + "\0");
  const current = hash.digest("hex");
  if (revision !== undefined && revision !== current) fail(409, "состав папки изменился, запросите список заново");
  const total = dirents.length;
  const truncated = offset + limit < total;
  return { entries: dirents.slice(offset, offset + limit), offset, total, revision: current,
    truncated, nextOffset: truncated ? offset + limit : null };
}

// Unpaged callers (old web clients and transfers) must never receive a partial directory.
export async function listWorkspaceDirectory(call, { path, offset, limit, revision, transfer = false }) {
  const all = offset === undefined && limit === undefined && revision === undefined;
  const page = pageOptions({ offset, limit, revision });
  const entries = [];
  const names = new Set();
  let total;
  for (;;) {
    const res = await call({ op: "list", path, ...page, ...(transfer ? { transfer: true } : {}) });
    if (res?.ok !== true) fail(409, res?.error || "не удалось прочитать папку");
    if (!Array.isArray(res.entries) || typeof res.truncated !== "boolean") fail(502, "неполный ответ среды");
    const end = page.offset + res.entries.length;
    if (res.offset === undefined && res.total === undefined && res.revision === undefined) {
      if (res.truncated || total !== undefined) fail(409, "список неполный, для чтения всей папки обновите среду");
      if (all) return res;
      // Emulate paging only when the old worker returned the entire list.
      const snapshot = crypto.createHash("sha256").update(JSON.stringify(res.entries)).digest("hex");
      if (page.revision && page.revision !== snapshot) fail(409, "состав папки изменился, запросите список заново");
      const next = page.offset + page.limit;
      const truncated = next < res.entries.length;
      return { ...res, entries: res.entries.slice(page.offset, next), total: res.entries.length,
        revision: snapshot, offset: page.offset, truncated, nextOffset: truncated ? next : null };
    }
    if (page.revision && res.revision !== page.revision) fail(409, "состав папки изменился, запросите список заново");
    if (res.offset !== page.offset || typeof res.revision !== "string" || !res.revision ||
        !Number.isSafeInteger(res.total) || res.total < 0 || (total !== undefined && total !== res.total) ||
        res.entries.length !== Math.min(page.limit, Math.max(0, res.total - page.offset)) ||
        res.truncated !== (end < res.total) || res.nextOffset !== (res.truncated ? end : null)) {
      fail(502, "некорректная или неполная страница каталога");
    }
    if (!all) return res;
    if (res.total > (transfer ? 10_000 : 50_000)) fail(413, "слишком большая папка, запросите список по страницам");
    total = res.total;
    for (const entry of res.entries) {
      if (!entry?.name || names.has(entry.name)) fail(502, "повтор или пропуск записи в каталоге");
      names.add(entry.name);
      entries.push(entry);
    }
    if (!res.truncated) return { ...res, offset: 0, entries };
    page.revision = res.revision;
    page.offset = end;
  }
}

export async function createWorkspaceWriter(call, { path, overwrite = true, status }) {
  const caps = status ?? await call({ op: "status", readOnly: true });
  if (caps?.ok !== true) fail(502, caps?.error || "среда недоступна");
  const staged = caps.stagedWrites === true;
  const transferId = crypto.randomBytes(16).toString("hex");
  let offset = 0;
  let started = false;
  let closed = false;

  async function write(buf) {
    if (closed) fail(409, "запись уже завершена");
    if (!staged && !started) {
      // Older workers write straight to the destination. Never truncate an existing file on them.
      const st = await call({ op: "stat", path, readOnly: true });
      if (st?.ok !== true) fail(502, st?.error || "не удалось проверить путь");
      if (st.exists !== false) fail(409, overwrite ? "для безопасной замены файла обновите среду" : "file exists (overwrite=false)");
    }
    started = true;
    const data = buf.toString("base64");
    const wr = await call(staged ? { op: "stageChunk", path, data, transferId, offset }
      : { op: "writeChunk", path, data, append: offset !== 0 });
    if (wr?.ok !== true || wr.size !== offset + buf.length) fail(502, wr?.error || "неполная запись файла в среду");
    offset += buf.length;
  }

  return {
    write,
    async commit() {
      if (closed) fail(409, "запись уже завершена");
      if (!started) await write(Buffer.alloc(0));
      const res = await call(staged ? { op: "commitFile", path, transferId, size: offset, overwrite }
        : { op: "stat", path, readOnly: true });
      if (res?.ok !== true || res.size !== offset || (!staged && (!res.exists || res.type !== "file"))) {
        fail(502, res?.error || "среда не подтвердила запись файла");
      }
      closed = true;
    },
    async abort() {
      if (closed) return;
      closed = true;
      // A delayed reply may mean commit already succeeded. Only discard our staging file.
      if (staged && started) await call({ op: "abortFile", path, transferId });
    },
  };
}
