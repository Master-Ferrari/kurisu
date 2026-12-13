import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createWebArtifacts } from "./web-artifacts.mjs";
import { createWebPane } from "./public/modules/web-artifacts.js";
import { textWidth } from "./public/framemono/grid.js";

test("web artifacts pane reflows and asks before publishing a specific draft", async () => {
  const calls = [];
  const page = { slug: "studio", revision: "fresh", changed: true, published: false, url: "https://amadeus.master-ferrari.com/studio" };
  const ui = createWebPane({
    getOwner: () => "a", draw() {}, api: async (_, { body }) => {
      calls.push(JSON.parse(body));
      return { pages: [page] };
    },
  });
  await ui.refresh();
  const items = () => ui.build(28, 22, 3, 4).at(-1).items;
  const click = label => items().find(i => i.text === label).onActivate();
  for (const item of items()) if (item.text) assert.ok(item.x + textWidth(item.text) <= 24);
  click("[опубликовать]");
  assert.equal(calls.length, 1);
  click("[отмена]");
  assert.equal(calls.length, 1);
  click("[опубликовать]");
  await click("[подтвердить]");
  assert.deepEqual(calls[1], { operation: "publish", slug: "studio", revision: "fresh" });
});

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const { manage, serve } = createWebArtifacts(db);
  function get(path, headers = {}) {
    const res = {
      writeHead(status, headers) { Object.assign(this, { status, headers }); return this; },
      end(body) { this.body = body; },
    };
    serve({ method: "GET", headers }, res, path);
    return res;
  }
  const save = { operation: "save", slug: "demo-1", files: [
    { path: "index.html", content: "<script src='js/main.js'></script>" },
    { path: "js/main.js", content: "document.title='demo'" },
    { path: "img/a.png", content: "AAE=", base64: true },
  ] };
  return { manage, save, get };
}

test("web artifacts: only owners manage drafts, only explicit UI publication changes live files", t => {
  const { manage, save, get } = fixture(t);
  const { slug } = save;
  const { revision } = manage("a", save, true);
  const action = operation => ({ operation, slug, revision });
  assert.equal(get("/" + slug).status, 404);
  assert.equal(manage("b", { operation: "list" }).pages.length, 0);
  assert.throws(() => manage("b", save), { status: 409 });
  for (const op of ["publish", "preview", "delete", "unpublish", "save", "read"]) {
    assert.throws(() => manage("b", action(op)), { status: 404 });
    if (!["save", "read"].includes(op)) assert.throws(() => manage("a", action(op), true), { status: 403 });
  }
  const preview = new URL(manage("a", action("preview")).url).pathname;
  assert.equal(get(preview).status, 200);
  assert.equal(get("/" + slug).status, 404);
  manage("a", action("publish"));
  const shell = get("/" + slug);
  assert.match(shell.body, /sandbox="allow-scripts"/);
  assert.doesNotMatch(shell.body, /allow-same-origin|<script/);
  const base = "/web-assets/" + revision + "/";
  assert.equal(get(base + "index.html").status, 404);
  const doc = get(base + "index.html", { "sec-fetch-dest": "iframe" });
  assert.match(doc.headers["Content-Security-Policy"], /sandbox allow-scripts; default-src 'none'/);
  assert.equal(get(base + "js/main.js").body.toString(), save.files[1].content);
  assert.equal(get(base + "js/main.js", { "service-worker": "script" }).status, 404);
  assert.deepEqual(get(base + "img/a.png").body, Buffer.from([0, 1]));
  const next = manage("a", { ...save, revision, files: [save.files[0]] }, true);
  assert.equal(next.changed, true);
  assert.equal(get(base + "js/main.js").status, 200);
  assert.equal(get(preview.replace("preview", "js/main.js")).status, 404);
  assert.throws(() => manage("a", action("publish")), { status: 409 });
  manage("a", { ...next, operation: "publish" });
  assert.equal(get(base + "js/main.js").status, 404);
  manage("a", { ...next, operation: "unpublish" });
  assert.equal(get("/" + slug).status, 404);
  manage("a", { ...next, operation: "delete" });
  assert.equal(manage("a", { operation: "list" }).pages.length, 0);
});

test("web artifacts: reject reserved routes, traversal, duplicates and oversized bundles", t => {
  const { manage, save } = fixture(t);
  for (const slug of ["app", "admin", "health", "internal", "web-assets", "enroll", "device", "../x", "a/b", "A", "a--b"]) {
    assert.throws(() => manage("a", { ...save, slug }), { status: 400 });
  }
  for (const path of ["../app.js", "/app.js", "a\\b.js", "x%2fy.js", "index.html", "other.html", ".env"]) {
    assert.throws(() => manage("a", { ...save, files: [...save.files, { path, content: "x" }] }), { status: 400 });
  }
  assert.throws(() => manage("a", { ...save, files: [{ path: "index.html", content: "x".repeat(950001) }] }), { status: 413 });
});
