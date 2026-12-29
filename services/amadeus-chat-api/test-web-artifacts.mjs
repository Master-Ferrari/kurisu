import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { createWebArtifacts } from "./web-artifacts.mjs";
import { createWebPane } from "./public/modules/web-artifacts.js";
import { viewTitle } from "./public/modules/composer-header.js";
import { builtinDescriptions } from "./public/modules/mcp-descriptions.js";
import { textWidth } from "./public/framemono/grid.js";

test("web pages: served bridge and shell compile as browser scripts", async (t) => {
  const { req } = makeFixture(t);
  for (const name of ["bridge", "shell"]) {
    const res = await req("GET", `/_page-sdk/${name}.js`);
    assert.equal(res.status, 200);
    assert.doesNotThrow(() => new Function(res.body), name);
  }
});

function makeFixture(t, { maxPageAssetsBytes, pageApiRateLimitPerMin, clock } = {}) {
  const db = new DatabaseSync(":memory:");
  const pagesDbRoot = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-page-db-"));
  const pagesAssetsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-page-assets-"));
  t.after(() => {
    db.close();
    fs.rmSync(pagesDbRoot, { recursive: true, force: true });
    fs.rmSync(pagesAssetsRoot, { recursive: true, force: true });
  });

  const users = new Map([
    ["10001", "alice"],
    ["20002", "bob"],
    ["30003", "charlie"],
  ]);
  const byHandle = new Map([...users.entries()].map(([id, u]) => [u, id]));

  const wa = createWebArtifacts(db, {
    pagesDbRoot,
    pagesAssetsRoot,
    ...(maxPageAssetsBytes ? { maxPageAssetsBytes } : {}),
    ...(pageApiRateLimitPerMin !== undefined ? { pageApiRateLimitPerMin } : {}),
    ...(clock ? { clock } : {}),
    resolveOwnerUsername: async (owner) => (users.has(owner) ? `@${users.get(owner)}` : owner),
    lookupUsernameOwner: (h) => byHandle.get(String(h || "").replace(/^@+/, "").toLowerCase()) || null,
    resolveTargetIdentity: async (raw) => {
      const clean = String(raw || "").trim().replace(/^@+/, "").toLowerCase();
      if (byHandle.has(clean)) {
        const id = byHandle.get(clean);
        return { id, username: `@${clean}`, allowed: true };
      }
      if (users.has(clean)) return { id: clean, username: `@${users.get(clean)}`, allowed: true };
      return { id: "", username: "", allowed: false };
    },
  });

  async function req(method, rawUrl, { headers = {}, body = null } = {}) {
    const urlObj = new URL(rawUrl, "http://127.0.0.1");
    const pathname = urlObj.pathname;
    const payload = body !== null ? JSON.stringify(body) : "";
    const stream = Readable.from(payload ? [Buffer.from(payload, "utf8")] : []);
    stream.method = method;
    stream.url = rawUrl;
    stream.headers = {
      ...(body !== null ? { "content-type": "application/json" } : {}),
      ...headers,
    };
    const res = {
      status: 0,
      headers: {},
      body: "",
      buffer: Buffer.alloc(0),
      writeHead(status, h = {}) {
        this.status = status;
        this.headers = h;
        return this;
      },
      end(chunk = "") {
        if (Buffer.isBuffer(chunk)) {
          this.buffer = chunk;
          this.body = chunk.toString("utf8");
        } else {
          this.body = String(chunk || "");
          this.buffer = Buffer.from(this.body, "utf8");
        }
      },
    };
    const handled = await wa.serve(stream, res, pathname, urlObj);
    let json = null;
    try {
      json = JSON.parse(res.body);
    } catch {}
    return { handled, status: res.status, headers: res.headers, body: res.body, buffer: res.buffer, json };
  }

  return { wa, req, pagesDbRoot, pagesAssetsRoot };
}

test("web pages: publish at /<username>/<pagename>, immutable id across rename, unpublish & sandbox", async (t) => {
  const { wa, req } = makeFixture(t);

  const created = await wa.manage("10001", {
    operation: "publish",
    slug: "my-tool",
    title: "My Tool",
    html: "<!doctype html><html><head><title>Hi</title></head><body><h1>hello</h1></body></html>",
  });
  assert.equal(created.ok, true);
  const pageId = created.page.id;
  assert.match(pageId, /^[a-z0-9]{12}$/);
  assert.equal(created.page.path, "/alice/my-tool");
  assert.equal(created.page.url, "https://amadeus.master-ferrari.com/alice/my-tool");
  assert.equal(created.page.published, true);

  // Another user can use the exact same pagename under their own username!
  const bobPage = await wa.manage("20002", {
    operation: "publish",
    slug: "my-tool",
    html: "<html><body>bob</body></html>",
  });
  assert.equal(bobPage.page.path, "/bob/my-tool");
  assert.notEqual(bobPage.page.id, pageId);

  // Serve public shell + sandboxed frame (downloads/forms/popups allowed, NO allow-same-origin)
  const shell = await req("GET", "/alice/my-tool");
  assert.equal(shell.handled, true);
  assert.equal(shell.status, 200);
  assert.match(shell.body, /sandbox="allow-scripts allow-downloads allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-pointer-lock"/);
  assert.doesNotMatch(shell.body, /allow-same-origin/);
  assert.match(shell.body, new RegExp(`src="/_page-frame/${pageId}"`));

  // Frame rejects non-iframe sec-fetch-dest and injects bridge.js for iframe requests
  const directFrame = await req("GET", `/_page-frame/${pageId}`, {
    headers: { "sec-fetch-dest": "document" },
  });
  assert.equal(directFrame.status, 404);

  const iframeDoc = await req("GET", `/_page-frame/${pageId}`, {
    headers: { "sec-fetch-dest": "iframe" },
  });
  assert.equal(iframeDoc.status, 200);
  assert.match(iframeDoc.body, /<script src="\/_page-sdk\/bridge\.js"><\/script>/);
  assert.match(iframeDoc.body, /<h1>hello<\/h1>/);
  assert.match(iframeDoc.headers["Content-Security-Policy"], /allow-downloads/);
  assert.doesNotMatch(iframeDoc.headers["Content-Security-Policy"], /default-src 'none'/);

  // Rename slug & title using immutable id
  const renamed = await wa.manage("10001", {
    operation: "update",
    id: pageId,
    slug: "renamed-tool",
    title: "Renamed",
  });
  assert.equal(renamed.page.id, pageId);
  assert.equal(renamed.page.path, "/alice/renamed-tool");
  assert.equal((await req("GET", "/alice/my-tool")).status, 404);
  assert.equal((await req("GET", "/alice/renamed-tool")).status, 200);

  // Unpublish returns 404, keeps page intact for republish
  await wa.manage("10001", { operation: "unpublish", id: pageId });
  assert.equal((await req("GET", "/alice/renamed-tool")).status, 404);
  assert.equal((await req("GET", `/_page-frame/${pageId}`, { headers: { "sec-fetch-dest": "iframe" } })).status, 404);

  await wa.manage("10001", { operation: "update", id: pageId, published: true });
  assert.equal((await req("GET", "/alice/renamed-tool")).status, 200);
});

test("web pages: privacy gate hides HTML for restricted pages and enforces approved users", async (t) => {
  const { wa, req } = makeFixture(t);

  const { page } = await wa.manage("10001", {
    operation: "publish",
    slug: "secret-board",
    html: "<html><body>SECRET_PAYLOAD_123</body></html>",
    viewAccess: "approved",
    approvedUsers: ["@bob"],
  });

  // Anonymous visitor gets Telegram login gate, NOT the HTML
  const anon = await req("GET", "/alice/secret-board");
  assert.equal(anon.status, 200);
  assert.match(anon.body, /войти через Amadeus/);
  assert.doesNotMatch(anon.body, /SECRET_PAYLOAD_123/);
  assert.equal(
    (await req("GET", `/_page-frame/${page.id}`, { headers: { "sec-fetch-dest": "iframe" } })).status,
    403
  );

  // Non-approved Amadeus user (charlie) gets 403 gate
  const charlie = await req("GET", "/alice/secret-board", {
    headers: { "x-amadeus-page-user": "30003" },
  });
  assert.equal(charlie.status, 403);
  assert.match(charlie.body, /@charlie/);
  assert.doesNotMatch(charlie.body, /SECRET_PAYLOAD_123/);

  // Approved user (bob) gets shell and iframe HTML
  const bobShell = await req("GET", "/alice/secret-board", {
    headers: { "x-amadeus-page-user": "20002" },
  });
  assert.equal(bobShell.status, 200);
  assert.match(bobShell.body, /id="amadeus-page-frame"/);

  const bobFrame = await req("GET", `/_page-frame/${page.id}`, {
    headers: { "sec-fetch-dest": "iframe", "x-amadeus-page-user": "20002" },
  });
  assert.equal(bobFrame.status, 200);
  assert.match(bobFrame.body, /SECRET_PAYLOAD_123/);

  // Removing bob revokes access immediately
  await wa.manage("10001", { operation: "remove_approved", id: page.id, userId: "20002" });
  const bobRevoked = await req("GET", `/_page-frame/${page.id}`, {
    headers: { "sec-fetch-dest": "iframe", "x-amadeus-page-user": "20002" },
  });
  assert.equal(bobRevoked.status, 403);
});

test("web pages: personal SQLite 3-tier access (ro/dml/ddl), server user functions, triggers & persistence across rename", async (t) => {
  const { wa, req, pagesDbRoot } = makeFixture(t);

  const { page } = await wa.manage("10001", {
    operation: "publish",
    slug: "guestbook",
    html: "<html><body>book</body></html>",
    viewAccess: "public",
    sqlEnabled: true,
    sqlWriteAccess: "approved",
    approvedUsers: ["@bob"],
  });

  // Owner initializes schema with CHECK + row-level protection triggers via manage('sql')
  const initRes = await wa.manage("10001", {
    operation: "sql",
    id: page.id,
    statements: [
      {
        sql: `CREATE TABLE notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          author_id TEXT NOT NULL CHECK (author_id = amadeus_user_id() OR amadeus_is_owner() = 1),
          author_name TEXT,
          body TEXT NOT NULL
        )`,
      },
      {
        sql: `CREATE TRIGGER guard_delete BEFORE DELETE ON notes BEGIN
          SELECT CASE WHEN OLD.author_id != amadeus_user_id() AND amadeus_is_owner() != 1
            THEN RAISE(ABORT, 'foreign row') END;
        END`,
      },
      {
        sql: "INSERT INTO notes (author_id, author_name, body) VALUES (amadeus_user_id(), amadeus_username(), ?)",
        params: ["owner note"],
      },
    ],
  });
  assert.equal(initRes.ok, true);

  // Anonymous visitor can SELECT (ro), but CANNOT INSERT or DROP
  const anonSelect = await req("POST", `/_page-api/${page.id}/sql`, {
    body: { sql: "SELECT author_name, body FROM notes" },
  });
  assert.equal(anonSelect.status, 200);
  assert.deepEqual(anonSelect.json.rows, [{ author_name: "alice", body: "owner note" }]);

  await assert.rejects(
    () =>
      req("POST", `/_page-api/${page.id}/sql`, {
        body: { sql: "INSERT INTO notes (author_id, author_name, body) VALUES ('999', 'anon', 'hack')" },
      }),
    { status: 403 }
  );

  // Approved user (bob) can INSERT own row with server-injected amadeus_user_id()
  const bobInsert = await req("POST", `/_page-api/${page.id}/sql`, {
    headers: { "x-amadeus-page-user": "20002" },
    body: {
      sql: "INSERT INTO notes (author_id, author_name, body) VALUES (amadeus_user_id(), amadeus_username(), ?)",
      params: ["bob note"],
    },
  });
  assert.equal(bobInsert.status, 200);
  assert.equal(bobInsert.json.changes, 1);

  // Bob CANNOT spoof author_id (CHECK constraint fails)
  await assert.rejects(
    () =>
      req("POST", `/_page-api/${page.id}/sql`, {
        headers: { "x-amadeus-page-user": "20002" },
        body: { sql: "INSERT INTO notes (author_id, author_name, body) VALUES ('10001', 'alice', 'spoof')" },
      }),
    { status: 400 }
  );

  // Bob CANNOT delete alice's row (trigger blocks it)
  await assert.rejects(
    () =>
      req("POST", `/_page-api/${page.id}/sql`, {
        headers: { "x-amadeus-page-user": "20002" },
        body: { sql: "DELETE FROM notes WHERE id = 1" },
      }),
    { status: 400 }
  );

  // Bob CANNOT DROP TABLE (DDL blocked for non-owner)
  await assert.rejects(
    () =>
      req("POST", `/_page-api/${page.id}/sql`, {
        headers: { "x-amadeus-page-user": "20002" },
        body: { sql: "DROP TABLE notes" },
      }),
    { status: 403 }
  );

  // Rename slug: SQLite DB survives intact because it is keyed by immutable page id
  await wa.manage("10001", { operation: "update", id: page.id, slug: "guestbook-v2" });
  const afterRename = await req("POST", `/_page-api/${page.id}/sql`, {
    body: { sql: "SELECT count(*) AS n FROM notes" },
  });
  assert.equal(afterRename.json.rows[0].n, 2);

  // Delete page removes the SQLite file on disk
  const dbFile = path.join(pagesDbRoot, "10001", `${page.id}.sqlite`);
  assert.equal(fs.existsSync(dbFile), true);
  await wa.manage("10001", { operation: "delete", id: page.id });
  assert.equal(fs.existsSync(dbFile), false);
});

test("web pages pane renders separate box per page, supports address rename, access toggle and delete confirm", async () => {
  const calls = [];
  let pageState = {
    id: "aabbcc112233",
    ownerSlug: "alice",
    slug: "studio",
    title: "Studio",
    path: "/alice/studio",
    url: "https://amadeus.master-ferrari.com/alice/studio",
    published: true,
    viewAccess: "public",
    sqlEnabled: true,
    sqlWriteAccess: "owner",
    approvedUsers: [{ id: "20002", username: "@bob" }],
    htmlBytes: 2048,
    dbBytes: 4096,
  };
  const ui = createWebPane({
    getOwner: () => "10001",
    draw() {},
    copyTextToClipboard: async () => true,
    showNotice() {},
    api: async (_, { body }) => {
      const parsed = JSON.parse(body);
      calls.push(parsed);
      if (parsed.operation === "update") {
        pageState = { ...pageState, ...parsed };
      }
      if (parsed.operation === "unpublish") {
        pageState = { ...pageState, published: false };
      }
      return { ok: true, ownerSlug: "alice", pages: [pageState] };
    },
  });

  await ui.refresh();
  const built = ui.build(48, 30, 3, 4);
  assert.match(built.find((i) => i.id === "web-title").text, /^пейджес · \/alice\//);
  assert.equal(built.find((i) => i.id === "web-list").label, "пейджес");
  assert.equal(viewTitle({ rightView: "web-artifacts" }), "пейджес");
  assert.match(builtinDescriptions.pages, /пейджес/);
  const scrollItems = () => ui.build(48, 30, 3, 4).find((i) => i.id === "web-list").items;
  const click = (label) => scrollItems().find((i) => i.text === label).onActivate();

  // Separate card box exists and all items stay inside width
  const items = scrollItems();
  assert.ok(items.some((i) => i.type === "box" && i.id === "web-card-aabbcc112233"));
  for (const item of items) {
    if (item.text) assert.ok(item.x + textWidth(item.text) <= 44, `${item.id}: ${item.text}`);
  }

  // Open access editor and switch viewAccess to approved
  click("[доступ]");
  await click("[одобренные]");
  assert.equal(calls.some((c) => c.operation === "update" && c.id === "aabbcc112233" && c.viewAccess === "approved"), true);

  // Unpublish directly from card
  await click("[снять]");
  assert.equal(calls.some((c) => c.operation === "unpublish" && c.id === "aabbcc112233"), true);

  // Delete asks confirmation first
  const beforeDel = calls.length;
  click("[удалить]");
  assert.equal(calls.length, beforeDel);
  await click("[подтвердить]");
  assert.equal(calls.some((c) => c.operation === "delete" && c.id === "aabbcc112233"), true);
});

test("pages built-in MCP server exposes page tools and read_pages_guide over stdio", async () => {
  const mcpScript = fileURLToPath(new URL("./amadeus-pc-mcp.mjs", import.meta.url));
  const responses = await new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [mcpScript], {
      env: { ...process.env, AMADEUS_ONLY_PAGES: "1", AMADEUS_OWNER: "10001" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const out = [];
    let buf = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) out.push(JSON.parse(line));
      }
    });
    proc.on("error", reject);
    proc.on("close", () => resolve(out));
    for (const req of [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_pages_guide", arguments: {} } },
    ]) {
      proc.stdin.write(JSON.stringify(req) + "\n");
    }
    proc.stdin.end();
  });

  assert.equal(responses[0].result.serverInfo.name, "pages");
  const names = responses[1].result.tools.map((t) => t.name);
  assert.deepEqual(names, [
    "read_pages_guide",
    "list_pages",
    "read_page",
    "publish_page",
    "update_page",
    "unpublish_page",
    "delete_page",
    "page_sql",
    "page_rpc",
    "upload_page_asset",
    "list_page_assets",
    "delete_page_asset",
  ]);
  assert.match(responses[2].result.content[0].text, /Пейджес Amadeus/);
  assert.match(responses[2].result.content[0].text, /application\/amadeus-server/);
  assert.match(responses[2].result.content[0].text, /upload_page_asset/);
});

test("web pages: <script type=application/amadeus-server> strips server code, locks direct SQL to rpc-only, and runs isolated bwrap RPC", async (t) => {
  const { wa, req } = makeFixture(t);

  // Syntax error in amadeus-server is rejected on publish
  await assert.rejects(
    () =>
      wa.manage("10001", {
        operation: "publish",
        slug: "broken-rpc",
        html: '<html><script type="application/amadeus-server">export function ( {</script></html>',
      }),
    { status: 400 }
  );

  const html = `<!doctype html>
<html>
<head>
  <script type="application/amadeus-server">
    const SERVER_SECRET_XYZ = "only-on-server-42";
    async function ensure(db) {
      await db.run("CREATE TABLE IF NOT EXISTS scores (user_id TEXT PRIMARY KEY, username TEXT, score INTEGER NOT NULL DEFAULT 0)");
    }
    export async function click(args, ctx) {
      if (!ctx.user.loggedIn) throw rpcError("нужно войти", 401);
      await ensure(ctx.db);
      await ctx.db.run(
        "INSERT INTO scores (user_id, username, score) VALUES (?, ?, 1) ON CONFLICT(user_id) DO UPDATE SET score = score + 1, username = excluded.username",
        [ctx.user.userId, ctx.user.username || ctx.user.userId]
      );
      const row = await ctx.db.get("SELECT user_id, username, score FROM scores WHERE user_id = ?", [ctx.user.userId]);
      return { ...row, hash: ctx.crypto.sha256(SERVER_SECRET_XYZ).slice(0, 8) };
    }
    export async function board(args, ctx) {
      await ensure(ctx.db);
      return await ctx.db.all("SELECT username, score FROM scores ORDER BY score DESC");
    }
    export async function tryEscape() {
      const checks = {};
      checks.hasProcess = typeof process !== "undefined";
      checks.hasRequire = typeof require !== "undefined";
      checks.hasFetch = typeof fetch !== "undefined";
      try {
        // codeGeneration.strings = false blocks new Function
        new Function("return 1")();
        checks.canEval = true;
      } catch {
        checks.canEval = false;
      }
      return checks;
    }
  </script>
</head>
<body><main>clicker</main></body>
</html>`;

  const created = await wa.manage("10001", {
    operation: "publish",
    slug: "clicker",
    html,
    sqlEnabled: true,
  });
  assert.equal(created.page.sqlWriteAccess, "rpc");
  assert.equal(created.page.hasServerRpc, true);
  assert.deepEqual(created.page.rpcFunctions, ["click", "board", "tryEscape"]);

  // Frame strips <script type="application/amadeus-server"> completely!
  const frame = await req("GET", `/_page-frame/${created.page.id}`, {
    headers: { "sec-fetch-dest": "iframe" },
  });
  assert.equal(frame.status, 200);
  assert.match(frame.body, /<main>clicker<\/main>/);
  assert.doesNotMatch(frame.body, /SERVER_SECRET_XYZ|application\/amadeus-server/);

  // Owner read still sees full HTML including server block
  const ownerRead = await wa.manage("10001", { operation: "read", id: created.page.id });
  assert.match(ownerRead.page.html, /SERVER_SECRET_XYZ/);

  // Direct client SQL is blocked (403) in rpc-only mode even for SELECT and even for owner!
  const directSqlAnon = await req("POST", `/_page-api/${created.page.id}/sql`, {
    body: { sql: "SELECT 1" },
  });
  assert.equal(directSqlAnon.status, 403);
  const directSqlOwner = await req("POST", `/_page-api/${created.page.id}/sql`, {
    headers: { "x-amadeus-page-user": "10001" },
    body: { sql: "SELECT 1" },
  });
  assert.equal(directSqlOwner.status, 403);

  // Anonymous call to click returns rpcError 401
  await assert.rejects(
    () =>
      req("POST", `/_page-api/${created.page.id}/rpc`, {
        body: { fn: "click", args: {} },
      }),
    { status: 401 }
  );

  // Authenticated bob calls click twice via isolated bwrap RPC
  const c1 = await req("POST", `/_page-api/${created.page.id}/rpc`, {
    headers: { "x-amadeus-page-user": "20002" },
    body: { fn: "click", args: {} },
  });
  assert.equal(c1.status, 200);
  assert.equal(c1.json.result.username, "bob");
  assert.equal(c1.json.result.score, 1);
  assert.equal(c1.json.result.hash.length, 8);

  const c2 = await req("POST", `/_page-api/${created.page.id}/rpc`, {
    headers: { "x-amadeus-page-user": "20002" },
    body: { fn: "click", args: {} },
  });
  assert.equal(c2.json.result.score, 2);

  // Board works for anonymous reader via RPC while raw SQL remains blocked
  const boardRes = await req("POST", `/_page-api/${created.page.id}/rpc`, {
    body: { fn: "board", args: {} },
  });
  assert.equal(boardRes.status, 200);
  assert.deepEqual(boardRes.json.result, [{ username: "bob", score: 2 }]);

  // Sandbox isolation checks inside bwrap worker
  const esc = await wa.manage("10001", { operation: "rpc", id: created.page.id, fn: "tryEscape" });
  assert.deepEqual(esc.result, {
    hasProcess: false,
    hasRequire: false,
    hasFetch: false,
    canEval: false,
  });
});

test("web pages: <script type=application/amadeus-shared> runs deterministic batched sync in bwrap with idempotency, clock skew & monotonicity", async (t) => {
  const { wa, req } = makeFixture(t);

  const html = `<!doctype html>
<html>
<head>
  <script type="application/amadeus-shared">
    export const initialState = { count: 0, rolls: [], lastBy: null };

    export function bump(state, args, ctx) {
      if (!ctx.user.loggedIn) throw rpcError("нужен вход", 401);
      const step = Math.floor(Number(args?.step || 1));
      if (step < 1 || step > 5) throw rpcError("step 1..5", 400);
      const next = structuredClone(state);
      next.count += step;
      next.rolls.push({ id: ctx.user.username, val: Math.floor(ctx.rand() * 100000), at: ctx.now });
      next.lastBy = ctx.user.username;
      return next;
    }
  </script>
</head>
<body><p>shared</p></body>
</html>`;

  const created = await wa.manage("10001", {
    operation: "publish",
    slug: "shared-demo",
    html,
  });
  // Shared block auto-enables SQLite in rpc-only mode
  assert.equal(created.page.sqlEnabled, true);
  assert.equal(created.page.sqlWriteAccess, "rpc");
  assert.equal(created.page.hasSharedSync, true);
  assert.deepEqual(created.page.sharedFunctions, ["bump"]);

  // Shared block is KEPT in iframe HTML (unlike amadeus-server which is stripped)
  const frame = await req("GET", `/_page-frame/${created.page.id}`, {
    headers: { "sec-fetch-dest": "iframe" },
  });
  assert.equal(frame.status, 200);
  assert.match(frame.body, /application\/amadeus-shared/);

  // Initial GET /sync initializes _amadeus_shared_state from initialState
  const initRes = await req("GET", `/_page-api/${created.page.id}/sync`);
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.rev, 0);
  assert.deepEqual(initRes.json.state, { count: 0, rolls: [], lastBy: null });
  assert.ok(initRes.json.syncSeed.length >= 16);

  const serverNow = initRes.json.serverNow;

  // Deterministic PRNG matches the exact same FNV-1a + Mulberry32 algorithm in client bridge
  function clientRng(seedStr, actionId) {
    const input = String(seedStr) + ":" + String(actionId);
    let h = 2166136261 >>> 0;
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    let a = h >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let x = Math.imul(a ^ (a >>> 15), 1 | a);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
  }
  const expectedRoll1 = Math.floor(clientRng(initRes.json.syncSeed, "act_bob_1")() * 100000);
  const expectedRoll2 = Math.floor(clientRng(initRes.json.syncSeed, "act_bob_2")() * 100000);

  // Batch with 2 valid actions, 1 invalid step (999), 1 clock-skewed (>10s), 1 non-monotonic rewind
  const batchRes = await req("POST", `/_page-api/${created.page.id}/sync`, {
    headers: { "x-amadeus-page-user": "20002" },
    body: {
      baseRev: 0,
      actions: [
        { id: "act_bob_1", fn: "bump", args: { step: 2 }, clientNow: serverNow - 500 },
        { id: "act_bob_bad_step", fn: "bump", args: { step: 999 }, clientNow: serverNow - 400 },
        { id: "act_bob_skew", fn: "bump", args: { step: 1 }, clientNow: serverNow - 25_000 },
        { id: "act_bob_rewind", fn: "bump", args: { step: 1 }, clientNow: serverNow - 900 },
        { id: "act_bob_2", fn: "bump", args: { step: 3 }, clientNow: serverNow - 100 },
      ],
    },
  });
  assert.equal(batchRes.status, 200);
  assert.equal(batchRes.json.rev, 2);
  assert.equal(batchRes.json.state.count, 5);
  assert.equal(batchRes.json.state.lastBy, "bob");
  assert.equal(batchRes.json.state.rolls.length, 2);
  assert.equal(batchRes.json.state.rolls[0].val, expectedRoll1);
  assert.equal(batchRes.json.state.rolls[1].val, expectedRoll2);

  assert.equal(batchRes.json.acks[0].ok, true);
  assert.equal(batchRes.json.acks[1].ok, false);
  assert.match(batchRes.json.acks[1].error, /step 1\.\.5/);
  assert.equal(batchRes.json.acks[2].ok, false);
  assert.match(batchRes.json.acks[2].error, /10с/);
  assert.equal(batchRes.json.acks[3].ok, false);
  assert.match(batchRes.json.acks[3].error, /монотонность/);
  assert.equal(batchRes.json.acks[4].ok, true);

  // Idempotency: resending act_bob_1 does NOT double-apply!
  const dupRes = await req("POST", `/_page-api/${created.page.id}/sync`, {
    headers: { "x-amadeus-page-user": "20002" },
    body: {
      baseRev: 0,
      actions: [{ id: "act_bob_1", fn: "bump", args: { step: 2 }, clientNow: serverNow }],
    },
  });
  assert.equal(dupRes.status, 200);
  assert.equal(dupRes.json.rev, 2);
  assert.equal(dupRes.json.state.count, 5);
  assert.equal(dupRes.json.acks[0].duplicate, true);

  // Concurrent second user (alice) applies on top cleanly (5 -> 6, no rollback of bob!)
  const aliceRes = await req("POST", `/_page-api/${created.page.id}/sync`, {
    headers: { "x-amadeus-page-user": "10001" },
    body: {
      baseRev: 0,
      actions: [{ id: "act_alice_1", fn: "bump", args: { step: 1 }, clientNow: serverNow }],
    },
  });
  assert.equal(aliceRes.status, 200);
  assert.equal(aliceRes.json.rev, 3);
  assert.equal(aliceRes.json.state.count, 6);
  assert.equal(aliceRes.json.state.lastBy, "alice");
});

test("web pages: static assets (docx/svg/binary), 30 MiB quota, Range/ETag/CORS, signed private URLs & cleanup", async (t) => {
  const { wa, req, pagesAssetsRoot } = makeFixture(t, { maxPageAssetsBytes: 2048 });

  const created = await wa.manage("10001", {
    operation: "publish",
    slug: "vkr-course",
    html: "<!doctype html><html><body><h1>course</h1></body></html>",
  });
  const pageId = created.page.id;
  assert.equal(created.page.assetCount, 0);
  assert.equal(created.page.assetBytes, 0);
  assert.equal(created.page.assetLimitBytes, 2048);

  // 1. Single-shot asset upload (.docx)
  const docxBytes = Buffer.from("PK\x03\x04fake-docx-payload-0123456789");
  const up1 = await wa.manage("10001", {
    operation: "asset_put",
    id: pageId,
    path: "docs/vkr.docx",
    contentBase64: docxBytes.toString("base64"),
  });
  assert.equal(up1.ok, true);
  assert.equal(
    up1.asset.mime,
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  );
  assert.equal(up1.usage.count, 1);
  assert.equal(up1.usage.totalBytes, docxBytes.length);

  // 2. Chunked upload (.svg) with SHA-256 verification
  const svgBytes = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
  const svgSha = crypto.createHash("sha256").update(svgBytes).digest("hex");
  const init = await wa.manage("10001", {
    operation: "asset_upload_init",
    id: pageId,
    path: "img/diagram.svg",
    totalBytes: svgBytes.length,
  });
  assert.equal(init.ok, true);
  await wa.manage("10001", {
    operation: "asset_upload_chunk",
    id: pageId,
    uploadId: init.uploadId,
    offset: 0,
    dataBase64: svgBytes.subarray(0, 20).toString("base64"),
  });
  await wa.manage("10001", {
    operation: "asset_upload_chunk",
    id: pageId,
    uploadId: init.uploadId,
    offset: 20,
    dataBase64: svgBytes.subarray(20).toString("base64"),
  });
  const fin = await wa.manage("10001", {
    operation: "asset_upload_finish",
    id: pageId,
    uploadId: init.uploadId,
    sha256: svgSha,
  });
  assert.equal(fin.ok, true);
  assert.equal(fin.asset.mime, "image/svg+xml");
  assert.equal(fin.usage.count, 2);

  // 3. Quota enforcement (2048 bytes in fixture; default is 30 MiB)
  await assert.rejects(
    () =>
      wa.manage("10001", {
        operation: "asset_put",
        id: pageId,
        path: "big.bin",
        contentBase64: Buffer.alloc(2000, 7).toString("base64"),
      }),
    { status: 413 }
  );

  // Overwriting an existing file replaces its previous size against quota cleanly
  const upReplace = await wa.manage("10001", {
    operation: "asset_put",
    id: pageId,
    path: "docs/vkr.docx",
    contentBase64: Buffer.from("PK\x03\x04updated-docx-bytes").toString("base64"),
  });
  assert.equal(upReplace.usage.count, 2);

  // 4. Public serving: CORS, ETag/304, Range/206, CSP sandbox, attachment on top-level SVG
  const optRes = await req("OPTIONS", `/_page-assets/${pageId}/docs/vkr.docx`);
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers["Access-Control-Allow-Origin"], "*");

  const getRes = await req("GET", `/_page-assets/${pageId}/docs/vkr.docx`);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body, "PK\x03\x04updated-docx-bytes");
  assert.equal(getRes.headers["Access-Control-Allow-Origin"], "*");
  assert.equal(getRes.headers["Content-Security-Policy"], "default-src 'none'; sandbox");
  assert.equal(getRes.headers["X-Content-Type-Options"], "nosniff");
  assert.ok(getRes.headers.ETag);

  const notMod = await req("GET", `/_page-assets/${pageId}/docs/vkr.docx`, {
    headers: { "if-none-match": getRes.headers.ETag },
  });
  assert.equal(notMod.status, 304);

  const partial = await req("GET", `/_page-assets/${pageId}/docs/vkr.docx`, {
    headers: { range: "bytes=4-10" },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.body, "updated");
  assert.match(partial.headers["Content-Range"], /^bytes 4-10\//);

  const svgDoc = await req("GET", `/_page-assets/${pageId}/img/diagram.svg`, {
    headers: { "sec-fetch-dest": "document" },
  });
  assert.equal(svgDoc.status, 200);
  assert.match(svgDoc.headers["Content-Disposition"], /attachment/);

  // 5. Private page (viewAccess: approved): direct access denied, HMAC-signed URL from /_page-api/<id>/assets works without cookie!
  await wa.manage("10001", {
    operation: "update",
    id: pageId,
    viewAccess: "approved",
    approvedUsers: ["@bob"],
  });

  const anonDirect = await req("GET", `/_page-assets/${pageId}/docs/vkr.docx`);
  assert.equal(anonDirect.status, 403);

  const charlieApi = await req("GET", `/_page-api/${pageId}/assets`, {
    headers: { "x-amadeus-page-user": "30003" },
  });
  assert.equal(charlieApi.status, 403);

  const bobSign = await req("POST", `/_page-api/${pageId}/assets`, {
    headers: { "x-amadeus-page-user": "20002" },
    body: { path: "docs/vkr.docx" },
  });
  assert.equal(bobSign.status, 200);
  assert.match(bobSign.json.url, /exp=\d+&sig=/);

  // Fetch signed URL with NO cookie (exactly like <iframe sandbox> Origin: null!)
  const signedGet = await req("GET", bobSign.json.url);
  assert.equal(signedGet.status, 200);
  assert.equal(signedGet.body, "PK\x03\x04updated-docx-bytes");

  // Tampered signature is rejected
  const tampered = await req("GET", bobSign.json.url.replace(/sig=[^&]+/, "sig=" + "a".repeat(32)));
  assert.equal(tampered.status, 403);

  // Unpublish hides asset even with valid signature
  await wa.manage("10001", { operation: "unpublish", id: pageId });
  assert.equal((await req("GET", bobSign.json.url)).status, 404);

  // Delete removes asset directory from disk
  await wa.manage("10001", { operation: "delete", id: pageId });
  assert.equal(fs.existsSync(path.join(pagesAssetsRoot, "10001", pageId)), false);
});

test("pages MCP: publish_page(htmlPath) and upload_page_asset(filePath) stream directly from disk (small + chunked)", async (t) => {
  const { wa } = makeFixture(t);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-page-mcp-"));
  const htmlFile = path.join(workDir, "site.html");
  const smallDoc = path.join(workDir, "notes.docx");
  const bigBin = path.join(workDir, "archive.bin");
  fs.writeFileSync(htmlFile, "<!doctype html><html><body><h1>from-disk</h1></body></html>", "utf8");
  fs.writeFileSync(smallDoc, Buffer.from("PK\x03\x04small-docx-disk"));
  // > 2 MiB to exercise chunked upload over legacy-chat JSON bridge!
  const bigPayload = crypto.randomBytes(2 * 1024 * 1024 + 12345);
  fs.writeFileSync(bigBin, bigPayload);

  const opMap = {
    list_pages: "list",
    read_page: "read",
    publish_page: "publish",
    update_page: "update",
    unpublish_page: "unpublish",
    delete_page: "delete",
    page_sql: "sql",
    page_rpc: "rpc",
    list_page_assets: "assets_list",
    upload_page_asset: "asset_put",
    page_asset_upload_init: "asset_upload_init",
    page_asset_upload_chunk: "asset_upload_chunk",
    page_asset_upload_finish: "asset_upload_finish",
    delete_page_asset: "asset_delete",
  };
  const actionsSeen = [];
  const bridgeServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        actionsSeen.push(body.action);
        const result = await wa.manage("10001", { ...body, operation: opMap[body.action] });
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
      } catch (err) {
        res
          .writeHead(err.status || 400, { "Content-Type": "application/json" })
          .end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
  });
  await new Promise((r) => bridgeServer.listen(0, "127.0.0.1", r));
  const port = bridgeServer.address().port;

  const mcpScript = fileURLToPath(new URL("./amadeus-pc-mcp.mjs", import.meta.url));
  const child = spawn(process.execPath, [mcpScript], {
    env: {
      ...process.env,
      AMADEUS_ONLY_PAGES: "1",
      AMADEUS_LEGACY_API_URL: `http://127.0.0.1:${port}/internal/legacy-chat`,
      AMADEUS_LEGACY_TOKEN: "test-token",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  t.after(async () => {
    try { child.kill(); } catch {}
    await new Promise((r) => bridgeServer.close(r));
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const pending = new Map();
  let buf = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let rpcId = 0;
  const callRpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++rpcId;
      const timer = setTimeout(() => reject(new Error(`MCP timeout for ${method}`)), 20_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  await callRpc("initialize", { protocolVersion: "2024-11-05", clientInfo: { name: "test", version: "1" }, capabilities: {} });

  // 1. publish_page using htmlPath (no inline html!)
  const pubResp = await callRpc("tools/call", {
    name: "publish_page",
    arguments: { slug: "disk-site", htmlPath: htmlFile },
  });
  const pubData = JSON.parse(pubResp.result.content[0].text);
  assert.equal(pubData.ok, true);
  const pageId = pubData.page.id;

  // 2. Small file upload via filePath (single-shot)
  const smallResp = await callRpc("tools/call", {
    name: "upload_page_asset",
    arguments: { id: pageId, path: "docs/notes.docx", filePath: smallDoc },
  });
  const smallData = JSON.parse(smallResp.result.content[0].text);
  assert.equal(smallData.ok, true);
  assert.equal(smallData.asset.size, 19);

  // 3. Large (>2 MiB) file upload via filePath (chunked init -> chunk -> finish with sha256)
  const bigResp = await callRpc("tools/call", {
    name: "upload_page_asset",
    arguments: { id: pageId, path: "data/archive.bin", filePath: bigBin },
  });
  const bigData = JSON.parse(bigResp.result.content[0].text);
  assert.equal(bigData.ok, true);
  assert.equal(bigData.asset.size, bigPayload.length);
  assert.equal(bigData.asset.sha256, crypto.createHash("sha256").update(bigPayload).digest("hex"));
  assert.ok(actionsSeen.includes("page_asset_upload_init"));
  assert.ok(actionsSeen.includes("page_asset_upload_chunk"));
  assert.ok(actionsSeen.includes("page_asset_upload_finish"));

  // 4. list_page_assets and delete_page_asset
  const listResp = await callRpc("tools/call", {
    name: "list_page_assets",
    arguments: { id: pageId },
  });
  const listData = JSON.parse(listResp.result.content[0].text);
  assert.equal(listData.count, 2);

  const delResp = await callRpc("tools/call", {
    name: "delete_page_asset",
    arguments: { id: pageId, path: "data/archive.bin" },
  });
  const delData = JSON.parse(delResp.result.content[0].text);
  assert.equal(delData.deleted, true);
  assert.equal(delData.usage.count, 1);
});

test("web pages security: protects _amadeus_shared_* from client /sql, limits SQLite VM steps, isolates anon shared clocks, strips __proto__, and rate-limits /_page-api", async (t) => {
  const { wa, req } = makeFixture(t);

  const sharedHtml = `<!doctype html>
<html>
<head>
  <script type="application/amadeus-shared">
    export const initialState = { ticks: 0, protoCheck: null };

    export function anonTick(state, args, ctx) {
      const next = structuredClone(state);
      next.ticks += Math.max(1, Math.min(5, Number(args?.delta || 1)));
      next.protoCheck = {
        hasOwnProto: Object.prototype.hasOwnProperty.call(args, "__proto__"),
        polluted: ({}).polluted === true || args?.polluted === true,
        at: ctx.now,
      };
      return next;
    }
  </script>
</head>
<body><p>public shared</p></body>
</html>`;

  // Explicitly open sqlWriteAccess to "public" so client /sql & /batch are active (dml for anon, ddl for owner)
  const created = await wa.manage("10001", {
    operation: "publish",
    slug: "shared-sec",
    html: sharedHtml,
    sqlEnabled: true,
    sqlWriteAccess: "public",
  });
  const pageId = created.page.id;

  // Initialize _amadeus_shared_* tables
  const syncInit = await req("GET", `/_page-api/${pageId}/sync`);
  assert.equal(syncInit.status, 200);
  const serverNow = syncInit.json.serverNow;

  // Owner creates a normal user table via manage("sql")
  await wa.manage("10001", {
    operation: "sql",
    id: pageId,
    sql: "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)",
  });

  // Normal table works via client /sql
  const okInsert = await req("POST", `/_page-api/${pageId}/sql`, {
    body: { sql: "INSERT INTO items (label) VALUES (?)", params: ["visible"] },
  });
  assert.equal(okInsert.status, 200);

  // Client /sql and /batch MUST deny any access to _amadeus_shared_* (ro, dml, and even owner ddl!)
  for (const badSql of [
    "SELECT * FROM _amadeus_shared_state",
    "SELECT * FROM _AMADEUS_SHARED_CLOCKS",
    "SELECT * FROM _amadeus_shared_acks",
    "INSERT INTO _amadeus_shared_clocks (user_id, last_ts) VALUES ('anon', 9999999999999)",
    "UPDATE _amadeus_shared_state SET state_json = '{}' WHERE id = 1",
    "DELETE FROM _amadeus_shared_acks",
  ]) {
    await assert.rejects(
      () => req("POST", `/_page-api/${pageId}/sql`, { body: { sql: badSql } }),
      { status: 403 },
      `expected 403 on anon /sql: ${badSql}`
    );
  }
  await assert.rejects(
    () =>
      req("POST", `/_page-api/${pageId}/batch`, {
        headers: { "x-amadeus-page-user": "10001" },
        body: {
          statements: [{ sql: "SELECT * FROM _amadeus_shared_state" }],
        },
      }),
    { status: 403 }
  );
  await assert.rejects(
    () =>
      req("POST", `/_page-api/${pageId}/sql`, {
        headers: { "x-amadeus-page-user": "10001" },
        body: { sql: "DROP TABLE _amadeus_shared_state" },
      }),
    { status: 403 }
  );

  // SQLite VM progress handler stops runaway WITH RECURSIVE CPU burn quickly (< 2s)
  const t0 = Date.now();
  await assert.rejects(
    () =>
      req("POST", `/_page-api/${pageId}/sql`, {
        body: {
          sql: "WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x + 1 FROM c WHERE x < 100000000) SELECT sum(x) FROM c",
        },
      }),
    { status: 400 }
  );
  assert.ok(Date.now() - t0 < 2500, "recursive query should abort promptly via progress handler");

  // Anonymous visitor 1 sending clientNow = serverNow + 9500 MUST NOT block anonymous visitor 2!
  const anon1 = await req("POST", `/_page-api/${pageId}/sync`, {
    body: {
      baseRev: 0,
      actions: [{ id: "anon_future_01", fn: "anonTick", args: { delta: 2 }, clientNow: serverNow + 9500 }],
    },
  });
  assert.equal(anon1.status, 200);
  assert.equal(anon1.json.acks[0].ok, true);
  assert.equal(anon1.json.state.ticks, 2);

  // Send raw payload containing own "__proto__" key from anonymous visitor 2 with normal/earlier clientNow
  const rawProtoPayload =
    `{"baseRev":1,"actions":[{"id":"anon_normal_02","fn":"anonTick","clientNow":${serverNow - 400},"args":{"delta":3,"__proto__":{"polluted":true}}}]}`;
  const urlObj = new URL(`/_page-api/${pageId}/sync`, "http://127.0.0.1");
  const rawStream = Readable.from([Buffer.from(rawProtoPayload, "utf8")]);
  rawStream.method = "POST";
  rawStream.url = urlObj.pathname;
  rawStream.headers = { "content-type": "application/json" };
  let rawBodyOut = "";
  let rawStatus = 0;
  await wa.serve(
    rawStream,
    {
      writeHead(s) {
        rawStatus = s;
        return this;
      },
      end(c = "") {
        rawBodyOut = Buffer.isBuffer(c) ? c.toString("utf8") : String(c);
      },
    },
    urlObj.pathname,
    urlObj
  );
  assert.equal(rawStatus, 200);
  const anon2Json = JSON.parse(rawBodyOut);
  assert.equal(anon2Json.acks[0].ok, true);
  assert.equal(anon2Json.state.ticks, 5);
  assert.equal(anon2Json.state.protoCheck.hasOwnProto, false);
  assert.equal(anon2Json.state.protoCheck.polluted, false);

  // Per-IP rate-limit on /_page-api/<id>/{sql,batch,rpc,sync}
  const rlFix = makeFixture(t, { pageApiRateLimitPerMin: 3 });
  const rlPage = await rlFix.wa.manage("10001", {
    operation: "publish",
    slug: "rl-demo",
    html: "<html><body>rl</body></html>",
    sqlEnabled: true,
  });
  for (let i = 0; i < 3; i++) {
    const r = await rlFix.req("POST", `/_page-api/${rlPage.page.id}/sql`, {
      headers: { "x-amadeus-client-ip": "198.51.100.10" },
      body: { sql: "SELECT 1 AS ok" },
    });
    assert.equal(r.status, 200);
  }
  const blockedRl = await rlFix.req("POST", `/_page-api/${rlPage.page.id}/sql`, {
    headers: { "x-amadeus-client-ip": "198.51.100.10" },
    body: { sql: "SELECT 1 AS ok" },
  });
  assert.equal(blockedRl.status, 429);
  // Different IP is unaffected
  const otherIp = await rlFix.req("POST", `/_page-api/${rlPage.page.id}/sql`, {
    headers: { "x-amadeus-client-ip": "198.51.100.11" },
    body: { sql: "SELECT 1 AS ok" },
  });
  assert.equal(otherIp.status, 200);
});

test("web pages security: update auto-switches sql_write_access from owner to rpc on amadeus-server, and hides metadata of private pages", async (t) => {
  const { wa, req } = makeFixture(t);

  // 1. Initially plain HTML with sqlEnabled: true -> defaults to sqlWriteAccess: "owner"
  const initial = await wa.manage("10001", {
    operation: "publish",
    slug: "upgrade-to-rpc",
    html: "<!doctype html><html><body>plain v1</body></html>",
    sqlEnabled: true,
  });
  assert.equal(initial.page.sqlWriteAccess, "owner");
  const openSelect = await req("POST", `/_page-api/${initial.page.id}/sql`, {
    body: { sql: "SELECT 42 AS n" },
  });
  assert.equal(openSelect.status, 200);

  // 2. Update adds <script type="application/amadeus-server"> without explicit sqlWriteAccess -> auto-locks to "rpc"
  const upgraded = await wa.manage("10001", {
    operation: "update",
    id: initial.page.id,
    html: `<!doctype html><html><head><script type="application/amadeus-server">
      export async function ping() { return { ok: true }; }
    </script></head><body>rpc v2</body></html>`,
  });
  assert.equal(upgraded.page.sqlWriteAccess, "rpc");

  const lockedSelect = await req("POST", `/_page-api/${initial.page.id}/sql`, {
    body: { sql: "SELECT 42 AS n" },
  });
  assert.equal(lockedSelect.status, 403);

  const rpcCall = await req("POST", `/_page-api/${initial.page.id}/rpc`, {
    body: { fn: "ping", args: {} },
  });
  assert.equal(rpcCall.status, 200);
  assert.deepEqual(rpcCall.json.result, { ok: true });

  // 3. Private page hides sqlEnabled, sqlWriteAccess, and private title on /_page-api/<id>/me and gate HTML
  const secretTitle = "TopSecretInternalRoadmap2027";
  const priv = await wa.manage("10001", {
    operation: "publish",
    slug: "roadmap",
    title: secretTitle,
    html: "<html><body>secret</body></html>",
    viewAccess: "approved",
    approvedUsers: ["@bob"],
    sqlEnabled: true,
    sqlWriteAccess: "rpc",
  });

  const anonMe = await req("GET", `/_page-api/${priv.page.id}/me`);
  assert.equal(anonMe.status, 200);
  assert.equal(anonMe.json.canView, false);
  assert.equal(anonMe.json.sqlEnabled, undefined);
  assert.equal(anonMe.json.sqlWriteAccess, undefined);
  assert.equal(anonMe.json.title, undefined);
  assert.doesNotMatch(anonMe.body, /TopSecretInternalRoadmap2027/);

  const charlieMe = await req("GET", `/_page-api/${priv.page.id}/me`, {
    headers: { "x-amadeus-page-user": "30003" },
  });
  assert.equal(charlieMe.status, 200);
  assert.equal(charlieMe.json.canView, false);
  assert.equal(charlieMe.json.sqlEnabled, undefined);
  assert.equal(charlieMe.json.sqlWriteAccess, undefined);

  const anonGate = await req("GET", "/alice/roadmap");
  assert.equal(anonGate.status, 200);
  assert.doesNotMatch(anonGate.body, /TopSecretInternalRoadmap2027/);
  assert.match(anonGate.body, /<title>@alice\/roadmap · вход · Amadeus<\/title>/);

  const charlieGate = await req("GET", "/alice/roadmap", {
    headers: { "x-amadeus-page-user": "30003" },
  });
  assert.equal(charlieGate.status, 403);
  assert.doesNotMatch(charlieGate.body, /TopSecretInternalRoadmap2027/);

  // Approved user (bob) sees full /me and real shell title
  const bobMe = await req("GET", `/_page-api/${priv.page.id}/me`, {
    headers: { "x-amadeus-page-user": "20002" },
  });
  assert.equal(bobMe.status, 200);
  assert.equal(bobMe.json.canView, true);
  assert.equal(bobMe.json.sqlEnabled, true);
  assert.equal(bobMe.json.sqlWriteAccess, "rpc");

  const bobShell = await req("GET", "/alice/roadmap", {
    headers: { "x-amadeus-page-user": "20002" },
  });
  assert.equal(bobShell.status, 200);
  assert.match(bobShell.body, /TopSecretInternalRoadmap2027/);
});

test("perimeter hardening: telegram-poller throttles unauthorized 'нет доступа' replies and client routes protect all HTML assets from framing", async () => {
  const { createTelegramPoller } = await import("./telegram-poller.mjs");
  const { handleClientRoutes } = await import("./routes/clients.mjs");

  // 1. Telegram poller 60s per-user cooldown on unauthorized "нет доступа"
  let now = 1_750_000_000_000;
  const sent = [];
  const poller = createTelegramPoller({
    db: {
      upsertTgUser() {},
      getTgKv: () => null,
      setTgKv() {},
    },
    adminService: {
      getAllowList: () => ["10001"],
    },
    accessRequests: {
      findPending: () => null,
    },
    getBotToken: () => "123456:FAKE_TOKEN",
    clock: () => now,
    fetchImpl: async (url, init = {}) => {
      const body = init.body ? JSON.parse(String(init.body)) : {};
      sent.push({ url: String(url), body });
      return {
        ok: true,
        status: 200,
        async json() {
          return { ok: true, result: { message_id: sent.length } };
        },
      };
    },
  });

  const makeDm = (uid, text, id) => ({
    update_id: id,
    message: {
      message_id: id,
      from: { id: Number(uid), is_bot: false, username: `u${uid}`, first_name: "Spammer" },
      chat: { id: Number(uid), type: "private" },
      text,
    },
  });

  for (let i = 1; i <= 5; i++) {
    await poller.processUpdate(makeDm("999111", `spam ${i}`, i));
    now += 1000;
  }
  assert.equal(sent.filter((s) => s.body.chat_id === "999111").length, 1);
  assert.equal(sent[0].body.text, "нет доступа");

  // Another unauthorized user is tracked independently
  await poller.processUpdate(makeDm("999222", "/start", 10));
  assert.equal(sent.filter((s) => s.body.chat_id === "999222").length, 1);

  // After 60s cooldown expires, user 999111 gets one fresh "нет доступа"
  now += 60_000;
  await poller.processUpdate(makeDm("999111", "/start", 11));
  assert.equal(sent.filter((s) => s.body.chat_id === "999111").length, 2);

  // 2. Client routes add X-Frame-Options: DENY and frame-ancestors 'none' to ALL HTML files under /app/clients/*
  const fakeRegistry = {
    readPublishedFile(id, relPath) {
      if (id !== "demo") return null;
      if (relPath === "sub/extra.html") {
        return { relPath, contentType: "text/html; charset=utf-8", content: "<html><body>sub</body></html>", meta: {} };
      }
      if (relPath === "app.js") {
        return { relPath, contentType: "application/javascript; charset=utf-8", content: "console.log(1);", meta: {} };
      }
      return null;
    },
    readDraftFile(_owner, id, relPath) {
      return this.readPublishedFile(id, relPath);
    },
  };

  async function reqClient(pathname) {
    const out = { status: 0, headers: {}, body: "" };
    await handleClientRoutes({
      req: { method: "GET", headers: {} },
      res: {
        writeHead(s, h = {}) {
          out.status = s;
          out.headers = h;
          return this;
        },
        end(b = "") {
          out.body = String(b);
        },
      },
      pathname,
      urlObj: new URL(pathname, "http://127.0.0.1"),
      owner: "10001",
      clientsRegistry: fakeRegistry,
    });
    return out;
  }

  for (const htmlPath of ["/app/clients/demo/sub/extra.html", "/app/clients/draft/demo/sub/extra.html"]) {
    const r = await reqClient(htmlPath);
    assert.equal(r.status, 200);
    assert.equal(r.headers["X-Frame-Options"], "DENY");
    assert.equal(r.headers["Content-Security-Policy"], "frame-ancestors 'none'");
  }
  const jsRes = await reqClient("/app/clients/demo/app.js");
  assert.equal(jsRes.status, 200);
  assert.equal(jsRes.headers["X-Frame-Options"], undefined);
});
