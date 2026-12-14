import { randomBytes } from "node:crypto";
import { readJsonBody, sendJson } from "./routes/helpers.mjs";

const ORIGIN = "https://amadeus.master-ferrari.com";
const RESERVED = new Set("app admin internal api auth health device enroll assets web-assets login logout console plugins dist downloads static help cdn-cgi snapshots".split(" "));
const TYPES = {
  html: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript",
  json: "application/json", txt: "text/plain", png: "image/png", jpg: "image/jpeg",
  jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  svg: "image/svg+xml", woff: "font/woff", woff2: "font/woff2", mp3: "audio/mpeg",
};
const token = () => randomBytes(24).toString("hex");
function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}
function validSlug(s) {
  return typeof s === "string" && s.length <= 48 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s) && !RESERVED.has(s);
}

function pack(files) {
  if (!Array.isArray(files) || !files.length || files.length > 64) fail(400, "нужно от 1 до 64 файлов");
  const bundle = Object.create(null);
  for (const file of files) {
    const { path, content, base64 = false } = file || {};
    if (typeof path !== "string" || path.length > 160 || !/^(?:[\w-]+\/)*[\w-]+(?:\.[\w-]+)+$/.test(path) ||
        !Object.hasOwn(TYPES, path.split(".").pop()) || (path.endsWith(".html") && path !== "index.html") ||
        bundle[path] || typeof content !== "string" || typeof base64 !== "boolean") fail(400, "неверный путь, тип или повтор файла");
    if (base64 && Buffer.from(content, "base64").toString("base64") !== content) fail(400, "неверный base64");
    bundle[path] = { path, content, base64 };
  }
  if (!bundle["index.html"] || bundle["index.html"].base64 || !bundle["index.html"].content.trim()) fail(400, "нужен текстовый index.html");
  const json = JSON.stringify(bundle);
  if (Buffer.byteLength(json) > 950000) fail(413, "размер страницы превышает 950 кб");
  return json;
}

export function createWebArtifacts(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS web_artifacts (
    slug TEXT PRIMARY KEY, owner TEXT NOT NULL, revision TEXT UNIQUE NOT NULL, draft TEXT NOT NULL,
    live_id TEXT UNIQUE, live TEXT, updated INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS web_artifact_owner ON web_artifacts(owner)`);
  const fields = "slug, revision, live_id, updated";
  const describe = row => ({
    slug: row.slug, url: ORIGIN + "/" + row.slug, revision: row.revision, updated: row.updated,
    published: !!row.live_id, changed: row.live_id !== row.revision,
  });
  const lookup = db.prepare("SELECT " + fields + " FROM web_artifacts WHERE slug=? AND owner=?");
  const previews = new Map();

  function manage(owner, { operation, slug, files, revision }, agent = false) {
    if (operation === "list") {
      const rows = db.prepare("SELECT " + fields + " FROM web_artifacts WHERE owner=? ORDER BY updated DESC").all(owner);
      return { ok: true, pages: rows.map(describe) };
    }
    if (!validSlug(slug)) fail(400, "выберите свободный адрес до 48 символов из a-z, цифр и дефисов");
    const row = lookup.get(slug, owner);
    if (operation === "read" && row) {
      const { draft } = db.prepare("SELECT draft FROM web_artifacts WHERE slug=?").get(slug);
      return { ok: true, ...describe(row), files: Object.values(JSON.parse(draft)) };
    }
    if (operation === "save" && !revision) {
      if (db.prepare("SELECT count(*) AS n FROM web_artifacts WHERE owner=?").get(owner).n >= 30) fail(409, "достигнут лимит в 30 страниц");
      const inserted = db.prepare("INSERT OR IGNORE INTO web_artifacts(slug,owner,revision,draft,updated) VALUES(?,?,?,?,?)")
        .run(slug, owner, token(), pack(files), Date.now());
      if (!inserted.changes) fail(409, "адрес занят");
    } else {
      if (!row) fail(404, "страница не найдена");
      if (row.revision !== revision) fail(409, "черновик изменился, обновите список");
      if (operation === "save") {
        db.prepare("UPDATE web_artifacts SET draft=?,revision=?,updated=? WHERE slug=? AND owner=?")
          .run(pack(files), token(), Date.now(), slug, owner);
      } else if (agent) {
        fail(403, "управление публикацией доступно только владельцу в интерфейсе");
      } else if (operation === "preview") {
        // Short-lived capability for the sandbox, which cannot use the app cookie.
        const key = token();
        for (const [id, p] of previews) if (p.until <= Date.now() || p.slug === slug) previews.delete(id);
        previews.set(key, { slug, revision, until: Date.now() + 300000 });
        return { ok: true, url: ORIGIN + "/web-assets/" + key + "/preview" };
      } else if (operation === "publish") {
        db.prepare("UPDATE web_artifacts SET live=draft,live_id=revision WHERE slug=? AND owner=?").run(slug, owner);
      } else if (operation === "unpublish") {
        db.prepare("UPDATE web_artifacts SET live=NULL,live_id=NULL WHERE slug=? AND owner=?").run(slug, owner);
      } else if (operation === "delete") {
        db.prepare("DELETE FROM web_artifacts WHERE slug=? AND owner=?").run(slug, owner);
        return { ok: true };
      } else fail(400, "неизвестная операция");
    }
    return { ok: true, ...describe(lookup.get(slug, owner)) };
  }

  async function api(req, res, owner) {
    if (req.method !== "POST" || !/^application\/json(?:;|$)/i.test(req.headers["content-type"] || "")) fail(403, "запрос отклонён");
    sendJson(res, 200, manage(owner, await readJsonBody(req, 1048576) || {}));
  }

  function serve(req, res, pathname) {
    if (!["GET", "HEAD"].includes(req.method)) return false;
    const asset = /^\/web-assets\/([a-f0-9]{48})\/([\w./-]+)$/.exec(pathname);
    const slug = pathname.slice(1);
    if (!asset && !validSlug(slug)) return false;
    const headers = {
      "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex, nofollow",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    };
    const missing = () => { res.writeHead(404, headers).end(); return true; };
    const id = asset ? asset[1] : db.prepare("SELECT live_id FROM web_artifacts WHERE slug=?").get(slug)?.live_id;
    if (!id || req.headers["service-worker"] || req.headers["sec-fetch-dest"] === "serviceworker") return missing();
    const preview = previews.get(id);
    if (preview && preview.until <= Date.now()) { previews.delete(id); return missing(); }
    const root = ORIGIN + "/web-assets/" + id + "/";
    if (!asset || (preview && asset[2] === "preview")) {
      headers["Cross-Origin-Opener-Policy"] = "same-origin";
      headers["Content-Type"] = "text/html; charset=utf-8";
      headers["Content-Security-Policy"] = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'; frame-src " + root;
      res.writeHead(200, headers).end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${preview ? "предпросмотр" : slug} · Amadeus</title><style>body{margin:0}iframe{display:block;border:0;width:100%;height:100dvh}</style><iframe title="веб-артефакт" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${root}index.html"></iframe>`);
      return true;
    }
    const row = preview
      ? db.prepare("SELECT draft AS data FROM web_artifacts WHERE revision=?").get(preview.revision)
      : db.prepare("SELECT live AS data FROM web_artifacts WHERE live_id=?").get(id);
    if (!row) return missing();
    const bundle = JSON.parse(row.data);
    const name = asset[2];
    if (!Object.hasOwn(bundle, name)) return missing();
    const file = bundle[name];
    const type = TYPES[name.split(".").pop()];
    const html = name === "index.html";
    if (html && req.headers["sec-fetch-dest"] !== "iframe") return missing();
    headers["Content-Type"] = type + (type.startsWith("text/") ? "; charset=utf-8" : "");
    headers["Access-Control-Allow-Origin"] = "*";
    headers["Content-Security-Policy"] = html
      ? `sandbox allow-scripts; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; script-src 'unsafe-inline' ${root}; style-src 'unsafe-inline' ${root}; img-src data: blob: ${root}; font-src data: ${root}; media-src blob: ${root}; connect-src ${root}`
      : "sandbox; default-src 'none'; frame-ancestors 'none'";
    res.writeHead(200, headers).end(Buffer.from(file.content, file.base64 ? "base64" : "utf8"));
    return true;
  }
  return { api, manage, serve };
}
