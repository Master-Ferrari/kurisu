import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Duplex, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import test from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";

import { createRelay } from "../kurisu-relay/relay.mjs";
import { channel } from "./node-wire.mjs";
import { createChatApiServer } from "./server.mjs";

const BLOCKED_BASENAME_RE =
  /^(openclaw\.json.*|\.env.*|id_rsa.*|id_ed25519.*|.*\.(key|pem|p12|pfx)|authorized_keys|shadow|passwd)$/i;
const BLOCKED_SEGMENT_RE = /(?:^|\/)(\.ssh|\.gnupg|credentials)(?:\/|$)/i;

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function createFakeWorkspaceDaemon(storageRoot) {
  const ptys = new Map();
  const stagedUpdates = new Map();

  function ownerProjectsRoot(owner) {
    if (!/^[1-9]\d{0,18}$/.test(String(owner || ""))) {
      throw new Error("Invalid owner");
    }
    const dir = path.join(storageRoot, String(owner), "projects");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return fs.realpathSync(dir);
  }

  function resolveSafe(baseRoot, relPath = ".", { allowMissing = false } = {}) {
    const clean = String(relPath || ".").replace(/\\/g, "/").trim().replace(/^\/+/, "") || ".";
    if (clean.includes("\0") || path.isAbsolute(clean)) throw new Error("Invalid path");
    const candidate = path.resolve(baseRoot, clean);
    const rel = path.relative(baseRoot, candidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("Path escapes root");
    if (!allowMissing && !fs.existsSync(candidate)) {
      const err = new Error("ENOENT");
      err.code = "ENOENT";
      throw err;
    }
    return {
      abs: candidate,
      rel: rel.replace(/\\/g, "/") || ".",
    };
  }

  function assertAgentSafe(rel) {
    if (!rel || rel === ".") return;
    if (BLOCKED_SEGMENT_RE.test(rel) || BLOCKED_BASENAME_RE.test(path.posix.basename(rel))) {
      throw new Error(`Sensitive file blocked: ${rel}`);
    }
  }

  async function connect({ relayOrigin, key, id, version = 1, shared = true, onSwitch = null, extraHeaders = {} }) {
    const abort = new AbortController();
    const res = await fetch(relayOrigin + "/app/workspace/v1/connect", {
      method: "POST",
      headers: { authorization: "Bearer " + key, ...extraHeaders },
      signal: abort.signal,
    });
    if (!res.ok) {
      throw Object.assign(new Error("connect HTTP " + res.status), { status: res.status });
    }
    const session = res.headers.get("x-workspace-session");
    assert.match(session || "", /^[\w-]{43}$/);

    let seq = 0;
    let uploadQueue = Promise.resolve();
    const sock = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        const buf = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk));
        uploadQueue = uploadQueue
          .then(async () => {
            for (let pos = 0; pos < buf.length; pos += 1024 * 1024) {
              const r = await fetch(relayOrigin + "/app/workspace/v1/data", {
                method: "POST",
                body: buf.subarray(pos, pos + 1024 * 1024),
                headers: {
                  authorization: "Bearer " + session,
                  "x-workspace-sequence": String(seq++),
                  ...extraHeaders,
                },
                signal: abort.signal,
              });
              if (!r.ok) throw new Error("data HTTP " + r.status);
            }
          })
          .then(() => cb(), (err) => cb(err));
      },
      destroy(err, cb) {
        abort.abort();
        cb(err);
      },
    });
    sock.setTimeout = () => {};

    pipeline(Readable.fromWeb(res.body), new Duplex({
      write(chunk, _enc, cb) {
        sock.push(chunk);
        cb();
      },
      read() {},
    })).catch(() => {
      sock.destroy();
    });

    let wire;
    wire = channel(
      sock,
      async (method, args) => {
        if (method === "update") {
          if (args.action === "stage") {
            stagedUpdates.set(args.target, args.bundle);
            return args.target;
          }
          if (args.action === "apply") {
            if (!args.force && ptys.size > 0) return "busy";
            setTimeout(() => {
              sock.destroy();
              onSwitch?.(args.target, args);
            }, 15);
            return "switching";
          }
          throw new Error("unknown update action");
        }

        if (method === "projects") {
          const root = ownerProjectsRoot(args.owner);
          const { abs, rel } = resolveSafe(root, args.relPath || ".");
          if (args.action === "list") {
            const entries = await fsp.readdir(abs, { withFileTypes: true });
            const dirs = [];
            for (const e of entries) {
              if (!e.isDirectory()) continue;
              const childRel = rel === "." ? e.name : `${rel}/${e.name}`;
              const st = await fsp.stat(path.join(abs, e.name));
              dirs.push({ name: e.name, relPath: childRel, mtimeMs: st.mtimeMs });
            }
            dirs.sort((a, b) => a.name.localeCompare(b.name));
            return { currentRel: rel, dirs };
          }
          if (args.action === "mkdir") {
            const name = String(args.name || "").trim();
            if (!/^[A-Za-z0-9._-]{1,64}$/.test(name) || name === "." || name === "..") {
              return { ok: false, error: "invalid folder name" };
            }
            const targetAbs = path.join(abs, name);
            await fsp.mkdir(targetAbs, { recursive: true });
            const createdRel = rel === "." ? name : `${rel}/${name}`;
            return { ok: true, created: { name, relPath: createdRel } };
          }
          if (args.action === "delete") {
            if (rel === ".") return { ok: false, error: "cannot delete root" };
            await fsp.rm(abs, { recursive: true, force: true });
            return { ok: true };
          }
          return { ok: false, error: "unknown projects action" };
        }

        if (method === "fs") {
          const projectsRoot = ownerProjectsRoot(args.owner);
          const projRaw = String(args.project || ".").trim();
          let projRoot = projectsRoot;
          if (projRaw && projRaw !== ".") {
            const resolvedProj = resolveSafe(projectsRoot, projRaw, { allowMissing: true });
            if (!fs.existsSync(resolvedProj.abs)) {
              if (args.readOnly && ["write", "edit", "mkdir", "delete", "writeChunk"].includes(args.op)) {
                return { ok: false, error: "read-only" };
              }
              await fsp.mkdir(resolvedProj.abs, { recursive: true });
            }
            projRoot = fs.realpathSync(resolvedProj.abs);
          }
          if (args.readOnly && ["write", "edit", "mkdir", "delete", "writeChunk"].includes(args.op)) {
            return { ok: false, error: "read-only" };
          }
          if (args.op === "status") {
            return { ok: true, connected: true, project: projRaw || ".", exists: true };
          }
          if (args.op === "stat") {
            const { abs, rel } = resolveSafe(projRoot, args.path || ".", { allowMissing: true });
            if (args.agentMode) assertAgentSafe(rel);
            if (!fs.existsSync(abs)) return { ok: true, exists: false, type: "missing", size: 0, mtimeMs: 0 };
            const st = await fsp.stat(abs);
            return {
              ok: true,
              exists: true,
              type: st.isDirectory() ? "dir" : "file",
              size: st.size,
              mtimeMs: st.mtimeMs,
            };
          }
          if (args.op === "list") {
            const { abs, rel } = resolveSafe(projRoot, args.path || ".");
            if (args.agentMode) assertAgentSafe(rel);
            const dirents = await fsp.readdir(abs, { withFileTypes: true });
            const entries = [];
            for (const d of dirents) {
              const childRel = rel === "." ? d.name : `${rel}/${d.name}`;
              if (args.agentMode) {
                try {
                  assertAgentSafe(childRel);
                } catch {
                  continue;
                }
              }
              const st = await fsp.stat(path.join(abs, d.name));
              entries.push({
                name: d.name,
                type: d.isDirectory() ? "dir" : "file",
                size: st.size,
                mtimeMs: st.mtimeMs,
              });
            }
            entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1));
            return { ok: true, path: rel, entries, truncated: false };
          }
          if (args.op === "read") {
            const { abs, rel } = resolveSafe(projRoot, args.path);
            if (args.agentMode) assertAgentSafe(rel);
            const buf = await fsp.readFile(abs);
            const lines = buf.toString("utf8").split(/\r?\n/);
            const startLine = Math.max(1, Number(args.startLine || 1));
            const endLine = Math.min(lines.length, Number(args.endLine || lines.length));
            return {
              ok: true,
              path: rel,
              startLine,
              endLine,
              totalLines: lines.length,
              truncated: false,
              sha256: sha256(buf),
              content: lines.slice(startLine - 1, endLine).join("\n"),
            };
          }
          if (args.op === "write") {
            const { abs, rel } = resolveSafe(projRoot, args.path, { allowMissing: true });
            if (args.agentMode) assertAgentSafe(rel);
            const existedBefore = fs.existsSync(abs);
            const beforeContent = existedBefore ? await fsp.readFile(abs, "utf8") : null;
            const currentSha = existedBefore ? sha256(Buffer.from(beforeContent, "utf8")) : "missing";
            if (args.expectedSha256 !== undefined && args.expectedSha256 !== currentSha) {
              return { ok: false, conflict: true, error: "File changed. Read again before editing." };
            }
            await fsp.mkdir(path.dirname(abs), { recursive: true });
            await fsp.writeFile(abs, args.content, "utf8");
            const bytes = Buffer.byteLength(args.content, "utf8");
            return {
              ok: true,
              path: rel,
              bytes,
              sha256: sha256(Buffer.from(args.content, "utf8")),
              beforeContent,
              afterContent: args.content,
              existedBefore,
            };
          }
          if (args.op === "edit") {
            const { abs, rel } = resolveSafe(projRoot, args.path);
            if (args.agentMode) assertAgentSafe(rel);
            const beforeContent = await fsp.readFile(abs, "utf8");
            const currentSha = sha256(Buffer.from(beforeContent, "utf8"));
            if (args.expectedSha256 !== undefined && args.expectedSha256 !== currentSha) {
              return { ok: false, conflict: true, error: "File changed. Read again before editing." };
            }
            const idx = beforeContent.indexOf(args.target);
            if (idx < 0) return { ok: false, error: "Target text not found in file." };
            const afterContent = args.replaceAll
              ? beforeContent.split(args.target).join(args.replacement)
              : beforeContent.replace(args.target, () => args.replacement);
            await fsp.writeFile(abs, afterContent, "utf8");
            return {
              ok: true,
              path: rel,
              replacements: 1,
              bytes: Buffer.byteLength(afterContent, "utf8"),
              sha256: sha256(Buffer.from(afterContent, "utf8")),
              beforeContent,
              afterContent,
            };
          }
          if (args.op === "search") {
            const { abs } = resolveSafe(projRoot, args.path || ".");
            const q = String(args.query || "").toLowerCase();
            const matches = [];
            const walk = async (dir) => {
              for (const d of await fsp.readdir(dir, { withFileTypes: true })) {
                const full = path.join(dir, d.name);
                const r = path.relative(projRoot, full).replace(/\\/g, "/");
                if (args.agentMode) {
                  try {
                    assertAgentSafe(r);
                  } catch {
                    continue;
                  }
                }
                if (d.isDirectory()) {
                  await walk(full);
                } else if (d.isFile()) {
                  const lines = (await fsp.readFile(full, "utf8")).split(/\r?\n/);
                  lines.forEach((ln, idx) => {
                    if (ln.toLowerCase().includes(q)) {
                      matches.push({ path: r, line: idx + 1, text: ln });
                    }
                  });
                }
              }
            };
            await walk(abs);
            return { ok: true, query: args.query, matches, truncated: false };
          }
          if (args.op === "delete") {
            const { abs, rel } = resolveSafe(projRoot, args.path);
            if (rel === ".") return { ok: false, error: "cannot delete root" };
            if (args.agentMode) assertAgentSafe(rel);
            await fsp.rm(abs, { recursive: true, force: true });
            return { ok: true };
          }
          if (args.op === "readChunk") {
            const { abs, rel } = resolveSafe(projRoot, args.path);
            if (args.agentMode) assertAgentSafe(rel);
            const st = await fsp.stat(abs);
            const offset = Math.max(0, Number(args.offset || 0));
            const length = Math.max(1, Number(args.length || 262144));
            const fh = await fsp.open(abs, "r");
            try {
              const buf = Buffer.allocUnsafe(Math.min(length, Math.max(1, st.size - offset)));
              const { bytesRead } = st.size > offset ? await fh.read(buf, 0, buf.length, offset) : { bytesRead: 0 };
              const slice = buf.subarray(0, bytesRead);
              return {
                ok: true,
                size: st.size,
                mtimeMs: st.mtimeMs,
                data: slice.toString("base64"),
                eof: offset + bytesRead >= st.size,
              };
            } finally {
              await fh.close();
            }
          }
          if (args.op === "writeChunk") {
            const { abs, rel } = resolveSafe(projRoot, args.path, { allowMissing: true });
            if (args.agentMode) assertAgentSafe(rel);
            await fsp.mkdir(path.dirname(abs), { recursive: true });
            const buf = args.data ? Buffer.from(args.data, "base64") : Buffer.alloc(0);
            if (args.append) await fsp.appendFile(abs, buf);
            else await fsp.writeFile(abs, buf);
            const st = await fsp.stat(abs);
            return { ok: true, size: st.size };
          }
          return { ok: false, error: "unknown fs op" };
        }

        if (method === "exec") {
          const projectsRoot = ownerProjectsRoot(args.owner);
          const projDir =
            args.project && args.project !== "."
              ? path.join(projectsRoot, args.project)
              : projectsRoot;
          await fsp.mkdir(projDir, { recursive: true });
          if (args.command.startsWith("sleep:")) {
            const ms = Number(args.command.slice(6)) || 50;
            await new Promise((r) => setTimeout(r, ms));
          }
          return {
            ok: true,
            exitCode: 0,
            stdout: `owner=${args.owner} project=${args.project} cmd=${args.command}\n`,
            stderr: "",
            timedOut: false,
          };
        }

        if (method === "execAbort") {
          return { ok: true };
        }

        if (method === "pty") {
          if (args.action === "open") {
            ownerProjectsRoot(args.owner);
            const state = {
              owner: args.owner,
              target: args.target,
              project: args.project,
              cols: args.cols,
              rows: args.rows,
            };
            ptys.set(args.sessionId, state);
            const banner = Buffer.from(`pty:${args.owner}:${args.target}:${args.project || "~"}\r\n`).toString("base64");
            queueMicrotask(() => {
              wire.call("ptyEvent", { sessionId: args.sessionId, data: banner, closed: false }).catch(() => {});
            });
            return { ok: true };
          }
          if (args.action === "write") {
            const p = ptys.get(args.sessionId);
            if (!p) throw new Error("pty not found");
            const input = Buffer.from(args.data || "", "base64").toString("utf8");
            const out = Buffer.from(`echo:${input} (${p.cols}x${p.rows})`).toString("base64");
            queueMicrotask(() => {
              wire.call("ptyEvent", { sessionId: args.sessionId, data: out, closed: false }).catch(() => {});
            });
            return { ok: true };
          }
          if (args.action === "resize") {
            const p = ptys.get(args.sessionId);
            if (!p) throw new Error("pty not found");
            p.cols = args.cols;
            p.rows = args.rows;
            return { ok: true };
          }
          if (args.action === "close") {
            ptys.delete(args.sessionId);
            queueMicrotask(() => {
              wire.call("ptyEvent", { sessionId: args.sessionId, data: "", closed: true, exitCode: 0 }).catch(() => {});
            });
            return { ok: true };
          }
        }

        throw new Error("unknown method " + method);
      },
      () => {
        ptys.clear();
      }
    );

    const helloOk = await wire.call("hello", { id, version, shared });
    assert.equal(helloOk, true);
    return {
      wire,
      sock,
      close() {
        sock.destroy();
      },
    };
  }

  return { connect, stagedUpdates };
}

test(
  "amadeus-workspace Stage 5B: relay tunnel, LAN HTTP guard, grants/default-grant, isolation, pc-tools, storage, console PTY, and auto-updates",
  { timeout: 30_000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ama-ws-test-"));
    const wsStorage = path.join(root, "ws-data");
    fs.mkdirSync(wsStorage, { recursive: true });

    const admin = "10001";
    const wsOwner = "20002";
    const guest = "30003";
    const stranger = "40004";
    const newUser = "50005";
    const internalKey = "k".repeat(48);

    const prevEnv = {
      AMADEUS_CORE_ONLY: process.env.AMADEUS_CORE_ONLY,
      AMADEUS_LAN_ENABLED: process.env.AMADEUS_LAN_ENABLED,
      AMADEUS_LAN_NODES: process.env.AMADEUS_LAN_NODES,
      AMADEUS_PUBLIC_URL: process.env.AMADEUS_PUBLIC_URL,
    };

    const fakeCodex = {
      isAvailable: () => true,
      listModels: async () => [{ id: "gpt-6.3-astra", shortId: "astra", label: "Astra", thinkingOptions: ["medium", "high"] }],
      getRateLimits: async () => ({ ok: true, providers: [] }),
    };
    const fakeAgy = {
      isAvailable: () => true,
      listModels: async () => [],
      getRateLimits: async () => ({ ok: true, items: [] }),
    };

    let loginCodesByUser = new Map();
    const app = createChatApiServer({
      baseOwner: admin,
      internalKey,
      openclawDir: root,
      dbPath: path.join(root, "core.db"),
      adminMetaPath: path.join(root, "admin-users.json"),
      loginCodesPath: path.join(root, "login-codes.json"),
      projectsPath: path.join(root, "projects.json"),
      artifactsPath: path.join(root, "artifacts.json"),
      vmOpts: { userBase: path.join(root, "vm-users") },
      enableTelegramPoller: false,
      codexEngine: fakeCodex,
      agyEngine: fakeAgy,
      openclawConfig: {
        channels: {
          telegram: {
            allowFrom: [admin, wsOwner, guest, stranger],
            accounts: { default: { botToken: "123456:ABCDEF_fake_token_for_workspace_tests" } },
          },
        },
        bindings: [
          { agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: admin } } },
          { agentId: "exec", match: { channel: "telegram", peer: { kind: "direct", id: wsOwner } } },
          { agentId: "exec", match: { channel: "telegram", peer: { kind: "direct", id: guest } } },
        ],
      },
      fetchImpl: async (url, init) => {
        if (String(url).endsWith("/sendMessage")) {
          const payload = JSON.parse(init.body);
          const m = String(payload.text || "").match(/<code>([^<]+)<\/code>/);
          if (m) loginCodesByUser.set(String(payload.chat_id), m[1]);
        }
        return Response.json({ ok: true, result: {} });
      },
    });

    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const corePort = app.server.address().port;
    const coreUrl = `http://127.0.0.1:${corePort}`;

    const relay = createRelay({
      dataDir: path.join(root, "relay"),
      adminKey: "r".repeat(48),
      chatApiKey: internalKey,
      chatApiPort: corePort,
      allowedUsers: new Set([admin, wsOwner, guest, stranger]),
    });
    relay.publicApi.listen(0, "127.0.0.1");
    await once(relay.publicApi, "listening");
    const relayOrigin = `http://127.0.0.1:${relay.publicApi.address().port}`;

    const clients = [];
    t.after(() => {
      for (const c of clients) c.close();
      relay.publicApi.closeAllConnections?.();
      relay.publicApi.close();
      app.shutdown();
      app.server.closeAllConnections?.();
      app.server.close();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(root, { recursive: true, force: true });
    });

    const coreApi = async (actor, method, pathname, body = undefined, expectedStatus = 200) => {
      const r = await fetch(coreUrl + pathname, {
        method,
        headers: {
          "x-amadeus-internal-key": internalKey,
          "x-amadeus-owner": actor,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const data = await r.json().catch(() => ({}));
      assert.equal(r.status, expectedStatus, `${method} ${pathname} -> ${r.status}: ${JSON.stringify(data)}`);
      return data;
    };

    // 1. Issue workspace invite -> ws1 (numbering starts at 1!)
    const issued = await coreApi(admin, "POST", "/admin/api/workspace-enrollment", {
      owner: wsOwner,
      action: "issue",
    });
    assert.equal(issued.workspaces.length, 1);
    assert.equal(issued.workspaces[0].id, "ws1");
    assert.equal(issued.workspaces[0].number, 1);
    assert.match(issued.invitation, /\/#ws_[\w-]{43}$/);
    const ws1Token = new URL(issued.invitation).hash.slice(1);
    const ws1Key = randomBytes(32).toString("base64url");

    // 2. LAN HTTP guard on /app/workspace/v1/* in relay.mjs
    process.env.AMADEUS_CORE_ONLY = "1";
    process.env.AMADEUS_LAN_ENABLED = "1";
    process.env.AMADEUS_LAN_NODES = "0";
    process.env.AMADEUS_PUBLIC_URL = "https://core.example.org";

    const blockedHttpPair = await fetch(relayOrigin + "/app/workspace/v1/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: ws1Token, key: ws1Key }),
    });
    assert.equal(blockedHttpPair.status, 403);
    assert.equal((await blockedHttpPair.json()).error, "подключение нод по http отключено в настройках core");

    // HTTPS (via trusted loopback X-Forwarded-Proto: https) succeeds!
    const httpsHeaders = { "x-forwarded-proto": "https" };
    const pairRes = await fetch(relayOrigin + "/app/workspace/v1/pair", {
      method: "POST",
      headers: { "content-type": "application/json", ...httpsHeaders },
      body: JSON.stringify({ token: ws1Token, key: ws1Key }),
    });
    assert.equal(pairRes.status, 200);
    assert.deepEqual(await pairRes.json(), { id: "ws1", owner: wsOwner });

    // Re-enable LAN nodes for local test simplicity
    delete process.env.AMADEUS_CORE_ONLY;
    delete process.env.AMADEUS_LAN_ENABLED;
    delete process.env.AMADEUS_LAN_NODES;
    delete process.env.AMADEUS_PUBLIC_URL;

    // 3. Connect ws1 through Relay SSE/data tunnel
    const daemon = createFakeWorkspaceDaemon(wsStorage);
    let client1 = await daemon.connect({
      relayOrigin,
      key: ws1Key,
      id: "ws1",
      version: 1,
      shared: true,
    });
    clients.push(client1);

    // 4. Non-admin workspace owner can log into /admin/api/me & /admin/api/check and manage ws1
    const meWsOwner = await coreApi(wsOwner, "GET", "/admin/api/me");
    assert.equal(meWsOwner.isAdmin, false);
    assert.equal(meWsOwner.ownsNode, false);
    assert.equal(meWsOwner.ownsWorkspace, true);
    await coreApi(stranger, "GET", "/admin/api/me", undefined, 403);

    // Rename ws1 -> "дев", grant guest, enable default-grant
    const renamed = await coreApi(wsOwner, "POST", "/admin/api/workspace-access", {
      action: "rename",
      id: "ws1",
      name: "ДЕВ",
    });
    assert.equal(renamed.workspace.name, "дев");
    assert.equal(renamed.workspace.online, true);
    assert.equal(renamed.workspace.ownerOnly, false);

    const grantedRes = await coreApi(wsOwner, "POST", "/admin/api/workspace-access", {
      action: "grant",
      id: "ws1",
      target: guest,
      enabled: true,
    });
    assert.equal(grantedRes.users.find((u) => u.id === guest)?.granted, true);

    await coreApi(wsOwner, "POST", "/admin/api/workspace-access", {
      action: "default-grant",
      id: "ws1",
      enabled: true,
    });

    // Adding a brand new user automatically grants ws1 via applyDefaultsForUser!
    await coreApi(admin, "POST", "/admin/api/users/upsert", {
      id: newUser,
      allowed: true,
      exec: false,
    });
    const newUserDevices = await coreApi(newUser, "GET", "/app/api/devices");
    assert.deepEqual(newUserDevices.workspaces, [
      { id: "ws1", number: 1, name: "дев", label: "дев · ws1", online: true },
    ]);

    // Devices & /app/api/me visibility: owner + guest see ws1, stranger sees []
    const guestMe = await coreApi(guest, "GET", "/app/api/me");
    assert.equal(guestMe.workspaces.length, 1);
    assert.equal(guestMe.workspaces[0].label, "дев · ws1");
    const strangerDevices = await coreApi(stranger, "GET", "/app/api/devices");
    assert.deepEqual(strangerDevices.workspaces, []);

    // 5. User isolation on shared ws1: owner & guest have completely separate /users/<uid>/projects
    await coreApi(wsOwner, "POST", "/app/api/ws/mkdir", { wsId: "ws1", parentRel: ".", name: "owner-only-proj" });
    await coreApi(guest, "POST", "/app/api/ws/mkdir", { wsId: "ws1", parentRel: ".", name: "demo" });
    const ownerDirs = await coreApi(wsOwner, "GET", "/app/api/ws/dirs?wsId=ws1&path=.");
    const guestDirs = await coreApi(guest, "GET", "/app/api/ws/dirs?wsId=ws1&path=.");
    assert.deepEqual(ownerDirs.dirs.map((d) => d.name), ["owner-only-proj"]);
    assert.deepEqual(guestDirs.dirs.map((d) => d.name), ["demo"]);

    // 6. Bind { mode: "ws", wsId: "ws1", relPath: "demo" } to guest's dialog & test /internal/pc-tools
    const createdChat = await coreApi(guest, "POST", "/app/api/sessions", {
      title: "ws test chat",
      engine: "codex",
      mirrorTelegram: false,
      workspace: { mode: "ws", wsId: "ws1", relPath: "demo" },
    });
    const sessionKey = createdChat.session.key;
    assert.deepEqual(createdChat.session.workspace, {
      mode: "ws",
      wsId: "ws1",
      relPath: "demo",
      name: "demo",
      label: "дев",
    });

    // Reject path traversal and unauthorized wsId on /app/api/sessions/workspace
    await coreApi(
      guest,
      "POST",
      "/app/api/sessions/workspace",
      { sessionKey, mode: "ws", wsId: "ws1", relPath: "../escape" },
      400
    );
    await coreApi(
      stranger,
      "POST",
      "/app/api/sessions",
      {
        title: "stranger chat",
        engine: "codex",
        mirrorTelegram: false,
      },
      200
    ).then(async (sChat) => {
      await coreApi(
        stranger,
        "POST",
        "/app/api/sessions/workspace",
        { sessionKey: sChat.session.key, mode: "ws", wsId: "ws1", relPath: "demo" },
        403
      );
    });

    // Mint a real session-scoped pc-tools token for guest's dialog
    const sessRow = app.db.getSession(sessionKey, guest);
    const pcToken = app.pcWorkspaceProxy.mintToken({
      owner: guest,
      sessionKey,
      purpose: "pc",
      workspaceKey: JSON.stringify(sessRow.workspace),
      pcs: [],
      workspaces: [{ alias: "ws1", wsId: "ws1", relPath: "demo", name: "demo", label: "дев" }],
    });

    const callPcTool = async (tool, args = {}) => {
      const r = await fetch(coreUrl + "/internal/pc-tools", {
        method: "POST",
        headers: {
          authorization: "Bearer " + pcToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ tool, args }),
      });
      assert.equal(r.status, 200);
      return await r.json();
    };

    // status (auto-selects single ws1 without passing pc!)
    const stTool = await callPcTool("status");
    assert.equal(stTool.ok, true);
    assert.equal(stTool.connected, true);
    assert.equal(stTool.wsId, "ws1");
    assert.equal(stTool.project, "demo");

    // write (records diff + blocks sensitive .env in agentMode!)
    const blockedEnv = await callPcTool("write", { path: ".env", content: "SECRET=1" });
    assert.equal(blockedEnv.ok, false);

    const write1 = await callPcTool("write", {
      path: "src/hello.js",
      content: 'export const msg = "hello";\n',
    });
    assert.equal(write1.ok, true);
    assert.equal(write1.existedBefore, false);
    assert.equal(write1.diff?.status, "created");
    assert.equal(write1.diff?.added, 1);

    // list & read
    const list1 = await callPcTool("list", { path: "src" });
    assert.equal(list1.ok, true);
    assert.deepEqual(list1.entries.map((e) => e.name), ["hello.js"]);

    const read1 = await callPcTool("read", { path: "src/hello.js" });
    assert.equal(read1.ok, true);
    assert.equal(read1.sha256, write1.sha256);
    assert.match(read1.content, /"hello"/);

    // edit (with sha256 check + diff)
    const staleEdit = await callPcTool("edit", {
      path: "src/hello.js",
      target: '"hello"',
      replacement: '"world"',
      expectedSha256: "0".repeat(64),
    });
    assert.equal(staleEdit.ok, false);
    assert.equal(staleEdit.conflict, true);

    const edit1 = await callPcTool("edit", {
      path: "src/hello.js",
      target: '"hello"',
      replacement: '"kurisu"',
      expectedSha256: read1.sha256,
    });
    assert.equal(edit1.ok, true);
    assert.equal(edit1.diff?.status, "modified");
    assert.equal(edit1.diff?.added, 1);
    assert.equal(edit1.diff?.removed, 1);

    // search
    const search1 = await callPcTool("search", { query: "KURISU" });
    assert.equal(search1.ok, true);
    assert.equal(search1.matches.length, 1);
    assert.equal(search1.matches[0].path, "src/hello.js");

    // exec without autoApprove -> blocked; interactive pcApprovals -> approved; autoApprove=true -> immediate
    const execBlocked = await callPcTool("exec", { command: "echo hi" });
    assert.equal(execBlocked.ok, false);
    assert.equal(execBlocked.approvalRequired, true);

    // Simulate active liveRun with approvalClient to verify interactive pcApprovals prompt & approval!
    const approvalClient = "c".repeat(32);
    const fakeRun = {
      runId: "run_test_ws",
      owner: guest,
      sessionKey,
      approvalClient,
    };
    app.chatOrchestrator.activeRuns.set(sessionKey, fakeRun);
    try {
      const pendingExecPromise = callPcTool("exec", { command: "uname -a" });
      let prompts = [];
      for (let i = 0; i < 30 && prompts.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 15));
        const pRes = await coreApi(guest, "POST", "/app/api/pc-approvals/pending", { client: approvalClient });
        prompts = pRes.prompts || [];
      }
      assert.equal(prompts.length, 1);
      assert.equal(prompts[0].command, "uname -a");
      await coreApi(guest, "POST", "/app/api/pc-approvals/answer", {
        client: approvalClient,
        id: prompts[0].id,
        decision: "once",
      });
      const approvedExec = await pendingExecPromise;
      assert.equal(approvedExec.ok, true);
      assert.match(approvedExec.stdout, /owner=30003 project=demo cmd=uname -a/);
    } finally {
      app.chatOrchestrator.activeRuns.delete(sessionKey);
    }

    // Enable autoApprove on session -> exec runs immediately without prompt
    await coreApi(guest, "POST", "/app/api/sessions/patch", { sessionKey, autoApprove: true });
    const autoExec = await callPcTool("exec", { command: "npm test" });
    assert.equal(autoExec.ok, true);
    assert.match(autoExec.stdout, /cmd=npm test/);

    // Enable readOnly on session -> mutating tools (write/edit/exec) are blocked while read works
    await coreApi(guest, "POST", "/app/api/sessions/patch", { sessionKey, readOnly: true });
    const roWrite = await callPcTool("write", { path: "ro.txt", content: "nope" });
    assert.equal(roWrite.ok, false);
    assert.equal(roWrite.readOnlyBlocked, true);
    const roExec = await callPcTool("exec", { command: "rm -rf ." });
    assert.equal(roExec.ok, false);
    assert.equal(roExec.readOnlyBlocked, true);
    const roRead = await callPcTool("read", { path: "src/hello.js" });
    assert.equal(roRead.ok, true);
    await coreApi(guest, "POST", "/app/api/sessions/patch", { sessionKey, readOnly: false });

    // Multi-workspace + transfer between two ws folders (ws1.1 demo -> ws1.2 backup)
    await coreApi(guest, "POST", "/app/api/ws/mkdir", { wsId: "ws1", parentRel: ".", name: "backup" });
    await coreApi(guest, "POST", "/app/api/sessions/workspace", {
      sessionKey,
      mode: "multi",
      items: [
        { mode: "ws", wsId: "ws1", relPath: "demo" },
        { mode: "ws", wsId: "ws1", relPath: "backup" },
      ],
    });
    const multiSess = app.db.getSession(sessionKey, guest);
    const multiToken = app.pcWorkspaceProxy.mintToken({
      owner: guest,
      sessionKey,
      purpose: "pc",
      workspaceKey: JSON.stringify(multiSess.workspace),
      pcs: [],
      workspaces: [
        { alias: "ws1.1", wsId: "ws1", relPath: "demo", name: "demo", label: "дев" },
        { alias: "ws1.2", wsId: "ws1", relPath: "backup", name: "backup", label: "дев" },
      ],
      transferEnabled: true,
    });
    const callMultiTool = async (tool, args = {}) => {
      const r = await fetch(coreUrl + "/internal/pc-tools", {
        method: "POST",
        headers: { authorization: "Bearer " + multiToken, "content-type": "application/json" },
        body: JSON.stringify({ tool, args }),
      });
      return await r.json();
    };
    const multiSt = await callMultiTool("status");
    assert.equal(multiSt.ok, true);
    assert.equal(multiSt.multi, true);
    assert.equal(multiSt.workspaces.length, 2);

    const ambigList = await callMultiTool("list", {});
    assert.equal(ambigList.ok, false);

    const xfer = await callMultiTool("transfer", {
      from: "ws1.1",
      to: "ws1.2",
      paths: ["src"],
    });
    assert.equal(xfer.ok, true);
    assert.equal(xfer.filesCopied, 1);
    const backupRead = await callMultiTool("read", { pc: "ws1.2", path: "src/hello.js" });
    assert.equal(backupRead.ok, true);
    assert.match(backupRead.content, /"kurisu"/);

    // 7. Storage routes (upload init/chunk/finish, list?wsId=ws1, artifact-text, download, delete)
    const uploadText = "Привет из обзора сред Amadeus!\nВторая строка.\n";
    const uploadBuf = Buffer.from(uploadText, "utf8");
    const upInit = await coreApi(guest, "POST", "/app/api/storage/upload/init", {
      wsId: "ws1",
      targetDir: "demo/docs",
      filename: "guide.md",
      totalSize: uploadBuf.length,
    });
    assert.ok(upInit.uploadId);
    const chunkResp = await fetch(
      `${coreUrl}/app/api/storage/upload/chunk?uploadId=${encodeURIComponent(upInit.uploadId)}&encoding=base64`,
      {
        method: "POST",
        headers: {
          "x-amadeus-internal-key": internalKey,
          "x-amadeus-owner": guest,
          "content-type": "application/json",
        },
        body: JSON.stringify({ dataBase64: uploadBuf.toString("base64") }),
      }
    );
    assert.equal(chunkResp.status, 200);
    const upFin = await coreApi(guest, "POST", "/app/api/storage/upload/finish", {
      uploadId: upInit.uploadId,
    });
    assert.equal(upFin.ok, true);
    assert.equal(upFin.file.relPath, "demo/docs/guide.md");

    const storageList = await coreApi(guest, "GET", "/app/api/storage/list?wsId=ws1&path=demo/docs");
    assert.equal(storageList.source, "ws");
    assert.deepEqual(storageList.files.map((f) => f.name), ["guide.md"]);

    const artText = await coreApi(guest, "GET", "/app/api/artifact-text?wsId=ws1&path=demo/docs/guide.md");
    assert.equal(artText.ok, true);
    assert.equal(artText.content, uploadText);

    const dlResp = await fetch(`${coreUrl}/app/api/storage/download?wsId=ws1&path=demo/docs/guide.md`, {
      headers: { "x-amadeus-internal-key": internalKey, "x-amadeus-owner": guest },
    });
    assert.equal(dlResp.status, 200);
    assert.equal(await dlResp.text(), uploadText);

    await coreApi(guest, "POST", "/app/api/storage/delete", {
      wsId: "ws1",
      relPath: "demo/docs/guide.md",
    });
    const afterDel = await coreApi(guest, "GET", "/app/api/storage/list?wsId=ws1&path=demo/docs");
    assert.equal(afterDel.files.length, 0);

    // 8. Console routes (/app/api/console/{devices,open,read,write,resize,close}) via Relay WITHOUT desktop permit!
    const issuedCode = await coreApi(admin, "POST", "/internal/login-code/issue", { owner: guest, topic: 0 });
    const loginRelay = await fetch(relayOrigin + "/app/login-code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: issuedCode.code }),
    });
    assert.equal(loginRelay.status, 200);
    const appCookie = (loginRelay.headers.get("set-cookie") || "").split(";")[0];

    const relayConsole = async (action, payload) => {
      const r = await fetch(`${relayOrigin}/app/api/console/${action}`, {
        method: "POST",
        headers: {
          cookie: appCookie,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
      });
      const json = await r.json();
      assert.equal(r.status, 200, `console/${action}: ${JSON.stringify(json)}`);
      return json;
    };

    const conDevs = await relayConsole("devices", {});
    const wsConDev = conDevs.devices.find((d) => d.deviceId === "ws:ws1");
    assert.ok(wsConDev);
    assert.equal(wsConDev.kind, "ws");
    assert.deepEqual(wsConDev.projects, ["backup", "demo"]);

    const openedCon = await relayConsole("open", {
      device: "ws:ws1",
      target: "project",
      project: "demo",
    });
    assert.ok(openedCon.id);

    // First read transitions from client's 'pending' -> 'ready' immediately
    let bannerText = "";
    for (let i = 0; i < 10 && !bannerText.includes("pty:30003:project:demo"); i++) {
      const rd = await relayConsole("read", { id: openedCon.id, status: i === 0 ? "pending" : "ready" });
      assert.equal(rd.status, "ready");
      if (rd.data) bannerText += Buffer.from(rd.data, "base64").toString("utf8");
    }
    assert.match(bannerText, /pty:30003:project:demo/);

    await relayConsole("resize", { id: openedCon.id, cols: 132, rows: 42 });
    await relayConsole("write", { id: openedCon.id, data: Buffer.from("pwd\n").toString("base64") });
    const echoRd = await relayConsole("read", { id: openedCon.id, status: "ready" });
    assert.match(Buffer.from(echoRd.data, "base64").toString("utf8"), /echo:pwd\n \(132x42\)/);

    // 9. Auto-update cycle: drains while PTY is open (busyCount === 1), switches once PTY closes, reconnects at v2!
    assert.equal(app.workspaces.busyCount("ws1"), 1);
    const updateLogs = [];
    let reconnectedClient = null;
    client1.close();
    await new Promise((r) => setTimeout(r, 40));

    // Offline persistence check: guest still sees ws1 with online: false and session keeps workspace!
    assert.equal(app.workspaces.inspect(guest, "ws1")?.online, false);
    const histWhileOffline = await coreApi(guest, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sessionKey)}`);
    assert.equal(histWhileOffline.workspace.mode, "multi");

    // Reconnect with onSwitch handler that brings ws1 back at target version (v2)
    client1 = await daemon.connect({
      relayOrigin,
      key: ws1Key,
      id: "ws1",
      version: 1,
      shared: true,
      onSwitch: (targetVer) => {
        setTimeout(async () => {
          reconnectedClient = await daemon.connect({
            relayOrigin,
            key: ws1Key,
            id: "ws1",
            version: targetVer,
            shared: true,
          });
          clients.push(reconnectedClient);
        }, 25);
      },
    });
    clients.push(client1);

    // Open a PTY on the new link to hold busyCount > 0 during fast update draining
    const holdPty = await relayConsole("open", { device: "ws:ws1", target: "home" });
    assert.equal(app.workspaces.busyCount("ws1"), 1);

    app.workspaces.updates.configure({
      getHubRelease: async () => ({ version: 2, bytes: Buffer.from("workspace-bundle-v2") }),
      getHubNodeVersion: () => 2,
      getUpdateMode: () => "fast",
      log: (msg) => updateLogs.push(msg),
    });

    await app.workspaces.updates.syncFromHub();
    for (let i = 0; i < 30 && app.workspaces.updates.status("ws1").phase !== "draining"; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(app.workspaces.updates.status("ws1").phase, "draining");
    assert.equal(daemon.stagedUpdates.has(2), true);

    // Close PTY -> busyCount drops to 0 -> update applies, ws1 reconnects at v2 -> phase === "updated"!
    await relayConsole("close", { id: holdPty.id });
    assert.equal(app.workspaces.busyCount("ws1"), 0);

    for (let i = 0; i < 80 && app.workspaces.updates.status("ws1").phase !== "updated"; i++) {
      await new Promise((r) => setTimeout(r, 40));
    }
    const finalStatus = app.workspaces.updates.status("ws1");
    assert.equal(finalStatus.phase, "updated");
    assert.equal(finalStatus.version, 2);
    assert.ok(updateLogs.some((l) => l.includes("[workspace-update] ws1 v1 -> v2")));
  }
);

test(
  "amadeus-workspace Stage 5B: ownerOnly (shared=false) guest restriction, admin delegation, revocation, onFileDiff in active run, and pc <-> ws transfer",
  { timeout: 25_000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ama-ws-test2-"));
    const wsStorage = path.join(root, "ws-data");
    const mountsRoot = path.join(root, "mounts");
    const pcDevId = "11111111-2222-3333-4444-555555555555";
    const pcBindId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const pcProjectDir = path.join(mountsRoot, pcDevId, "project");
    fs.mkdirSync(wsStorage, { recursive: true });
    fs.mkdirSync(pcProjectDir, { recursive: true });
    fs.writeFileSync(path.join(pcProjectDir, "from-pc.txt"), "hello from PC share!\n", "utf8");

    const admin1 = "10001";
    const admin2 = "10002";
    const owner = "20002";
    const guest = "30003";
    const internalKey = "m".repeat(48);

    const app = createChatApiServer({
      baseOwner: admin1,
      internalKey,
      mountsRoot,
      openclawDir: root,
      dbPath: path.join(root, "core.db"),
      adminMetaPath: path.join(root, "admin-users.json"),
      vmOpts: { userBase: path.join(root, "vm-users") },
      enableTelegramPoller: false,
      codexEngine: {
        isAvailable: () => true,
        listModels: async () => [{ id: "gpt-6.3-astra", shortId: "astra" }],
        getRateLimits: async () => ({ ok: true, providers: [] }),
      },
      agyEngine: {
        isAvailable: () => false,
        listModels: async () => [],
        getRateLimits: async () => ({ ok: false, items: [] }),
      },
      pilot: async (req) => {
        if (req.user === owner && req.action === "devices") {
          return {
            devices: [
              {
                id: pcDevId,
                binding: pcBindId,
                label: "DESKTOP",
                multiShare: false,
                shares: [{ id: "folder1", name: "my-pc-repo", write: true }],
              },
            ],
          };
        }
        if (req.user === owner && req.action === "bindings") {
          return { bindings: [{ id: pcBindId, label: "DESKTOP" }] };
        }
        return { devices: [], bindings: [] };
      },
      openclawConfig: {
        channels: {
          telegram: {
            allowFrom: [admin1, admin2, owner, guest],
            accounts: { default: { botToken: "" } },
          },
        },
        bindings: [
          { agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: admin1 } } },
          { agentId: "admin", match: { channel: "telegram", peer: { kind: "direct", id: admin2 } } },
          { agentId: "exec", match: { channel: "telegram", peer: { kind: "direct", id: owner } } },
        ],
      },
    });

    app.server.listen(0, "127.0.0.1");
    await once(app.server, "listening");
    const corePort = app.server.address().port;
    const coreUrl = `http://127.0.0.1:${corePort}`;

    const relay = createRelay({
      dataDir: path.join(root, "relay"),
      adminKey: "n".repeat(48),
      chatApiKey: internalKey,
      chatApiPort: corePort,
      allowedUsers: new Set([admin1, admin2, owner, guest]),
    });
    relay.publicApi.listen(0, "127.0.0.1");
    await once(relay.publicApi, "listening");
    const relayOrigin = `http://127.0.0.1:${relay.publicApi.address().port}`;

    const clients = [];
    t.after(() => {
      for (const c of clients) c.close();
      relay.publicApi.closeAllConnections?.();
      relay.publicApi.close();
      app.shutdown();
      app.server.closeAllConnections?.();
      app.server.close();
      fs.rmSync(root, { recursive: true, force: true });
    });

    const coreApi = async (actor, method, pathname, body = undefined, expectedStatus = 200) => {
      const r = await fetch(coreUrl + pathname, {
        method,
        headers: {
          "x-amadeus-internal-key": internalKey,
          "x-amadeus-owner": actor,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const data = await r.json().catch(() => ({}));
      assert.equal(r.status, expectedStatus, `${method} ${pathname} -> ${r.status}: ${JSON.stringify(data)}`);
      return data;
    };

    // Pair ws1 and connect with shared: false (no bwrap isolation -> ownerOnly!)
    const issued = await coreApi(admin1, "POST", "/admin/api/workspace-enrollment", {
      owner,
      action: "issue",
    });
    const token = new URL(issued.invitation).hash.slice(1);
    const key = randomBytes(32).toString("base64url");
    const pRes = await fetch(relayOrigin + "/app/workspace/v1/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, key }),
    });
    assert.equal(pRes.status, 200);

    const daemon = createFakeWorkspaceDaemon(wsStorage);
    const unsharedClient = await daemon.connect({
      relayOrigin,
      key,
      id: "ws1",
      version: 1,
      shared: false,
    });
    clients.push(unsharedClient);

    // Delegate management to admins; admin2 grants guest, but cannot rename
    await coreApi(admin2, "POST", "/admin/api/workspace-access", { action: "get", id: "ws1" }, 403);
    await coreApi(owner, "POST", "/admin/api/workspace-access", { action: "delegate", id: "ws1", enabled: true });
    await coreApi(admin2, "POST", "/admin/api/workspace-access", { action: "rename", id: "ws1", name: "бох" }, 403);
    await coreApi(owner, "POST", "/admin/api/workspace-access", { action: "rename", id: "ws1", name: "бох" });
    const panelRes = await coreApi(admin2, "POST", "/admin/api/workspace-access", {
      action: "grant",
      id: "ws1",
      target: guest,
      enabled: true,
    });
    assert.equal(panelRes.workspace.ownerOnly, true);

    // Because shared === false, owner CAN access ws1, while granted guest is BLOCKED with 403!
    await coreApi(owner, "GET", "/app/api/ws/dirs?wsId=ws1&path=.", undefined, 200);
    await coreApi(guest, "GET", "/app/api/ws/dirs?wsId=ws1&path=.", undefined, 403);

    // Test PC <-> WS transfer and onFileDiff recording on an active chat turn
    const chat = await coreApi(owner, "POST", "/app/api/sessions", {
      title: "pc+ws multi",
      engine: "codex",
      mirrorTelegram: false,
      workspace: {
        mode: "multi",
        items: [
          { mode: "pc", bindingId: pcBindId, deviceId: pcDevId, deviceLabel: "DESKTOP", name: "my-pc-repo" },
          { mode: "ws", wsId: "ws1", relPath: "cloud-copy" },
        ],
      },
    });
    const sk = chat.session.key;
    const savedSess = app.db.getSession(sk, owner);
    const tokenMulti = app.pcWorkspaceProxy.mintToken({
      owner,
      sessionKey: sk,
      purpose: "pc",
      workspaceKey: JSON.stringify(savedSess.workspace),
      pcs: [{ alias: "pc1", bindingId: pcBindId, deviceId: pcDevId, deviceLabel: "DESKTOP", name: "my-pc-repo" }],
      workspaces: [{ alias: "ws1", wsId: "ws1", relPath: "cloud-copy", name: "cloud-copy", label: "бох" }],
      transferEnabled: true,
    });

    const liveRun = { runId: "run_diff", owner, sessionKey: sk, externalDiffs: [] };
    app.chatOrchestrator.activeRuns.set(sk, liveRun);
    try {
      const callBridge = async (tool, args = {}) => {
        const r = await fetch(coreUrl + "/internal/pc-tools", {
          method: "POST",
          headers: { authorization: "Bearer " + tokenMulti, "content-type": "application/json" },
          body: JSON.stringify({ tool, args }),
        });
        return await r.json();
      };

      // Status lists both pc1 and ws1
      const st = await callBridge("status");
      assert.equal(st.ok, true);
      assert.equal(st.multi, true);
      assert.equal(st.pcs.length, 1);
      assert.equal(st.workspaces.length, 1);

      // Transfer pc1 -> ws1
      const toWs = await callBridge("transfer", {
        from: "pc1",
        to: "ws1",
        paths: ["from-pc.txt"],
      });
      assert.equal(toWs.ok, true);
      assert.equal(toWs.filesCopied, 1);

      // Edit file on ws1 -> records diff into liveRun.externalDiffs via onFileDiff!
      const edited = await callBridge("edit", {
        pc: "ws1",
        path: "from-pc.txt",
        target: "PC share!",
        replacement: "WS satellite!",
      });
      assert.equal(edited.ok, true);
      assert.equal(liveRun.externalDiffs.length, 1);
      assert.equal(liveRun.externalDiffs[0].path, "from-pc.txt");

      // Transfer modified file back ws1 -> pc1 under new name
      const toPc = await callBridge("transfer", {
        from: "ws1",
        to: "pc1",
        paths: ["from-pc.txt"],
        destPath: "back-from-ws.txt",
      });
      assert.equal(toPc.ok, true);
      assert.equal(fs.readFileSync(path.join(pcProjectDir, "back-from-ws.txt"), "utf8"), "hello from WS satellite!\n");
    } finally {
      app.chatOrchestrator.activeRuns.delete(sk);
    }

    // Revoke ws1 -> disconnects, releases name "бох", next invite issues ws2
    await coreApi(admin1, "POST", "/admin/api/workspace-enrollment", {
      owner,
      action: "revoke",
      id: "ws1",
    });
    assert.deepEqual(app.workspaces.list(owner), []);
    const issued2 = await coreApi(admin1, "POST", "/admin/api/workspace-enrollment", {
      owner,
      action: "issue",
    });
    assert.equal(issued2.workspaces[0].id, "ws2");
  }
);
