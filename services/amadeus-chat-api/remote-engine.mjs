import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { coreFiles } from "./core-files.mjs";
import { randomUUID } from "node:crypto";
import { callbacks } from "./node-wire.mjs";
import { packFiles, unpackFiles } from "./node-files.mjs";

function safeRelWithin(rootDir, targetPath) {
  if (!rootDir || !targetPath || !path.isAbsolute(targetPath)) return null;
  try {
    const rootReal = fs.realpathSync(rootDir);
    const targetReal = fs.realpathSync(targetPath);
    const rel = path.relative(rootReal, targetReal);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return rel.split(path.sep).join("/");
    }
  } catch {}
  return null;
}

function resolveSharedRel(rootDir, relPath) {
  if (!rootDir || typeof relPath !== "string" || !relPath || relPath.includes("\0")) return null;
  const clean = relPath.replace(/\\/g, "/");
  if (path.isAbsolute(clean) || clean === "." || clean === "..") return null;
  try {
    const rootReal = fs.realpathSync(rootDir);
    const candidate = path.resolve(rootReal, clean);
    const real = fs.realpathSync(candidate);
    const rel = path.relative(rootReal, real);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) return real;
  } catch {}
  return null;
}

const MAX_MCP_STREAMS = 128;
const MAX_MCP_CHUNK_BYTES = 512 * 1024;
const MAX_MCP_DATA_CHARS = 8 * 1024 * 1024;

// Only URLs and credentials minted by Core are accepted. The node sees opaque,
// turn-scoped handles and cannot choose the HTTP destination or headers.
export async function forwardTool(grants, { handle, body }) {
  const grant = grants.get(handle);
  if (!grant || grant.upgrade || typeof body !== "string") throw new Error("нет доступа к инструменту");
  if (grant.folder) {
    const request = JSON.parse(body);
    if (request.action === "core_files") {
      try {
        const data = await coreFiles(grant.folder, request);
        return { status: 200, body: JSON.stringify({ ok: true, ...data }) };
      } catch (err) {
        return { status: 200, body: JSON.stringify({ ok: false, error: err.code || err.message }) };
      }
    }
  }
  const response = await fetch(grant.url, {
    method: "POST", redirect: "error", signal: grant.signal,
    headers: { authorization: "Bearer " + grant.token, "content-type": "application/json" },
    body,
  });
  return { status: response.status, body: await response.text() };
}

export function forwardMcpOpen(grants, streams, { handle } = {}, notify) {
  const grant = grants.get(handle);
  if (!grant || !grant.upgrade) {
    return Promise.resolve({ ok: false, status: 403, body: JSON.stringify({ ok: false, error: "нет доступа к инструменту" }) });
  }
  if (grant.signal?.aborted) {
    return Promise.resolve({ ok: false, status: 410, body: JSON.stringify({ ok: false, error: "сессия инструмента завершена" }) });
  }
  if (streams.size >= MAX_MCP_STREAMS) {
    return Promise.resolve({ ok: false, status: 429, body: JSON.stringify({ ok: false, error: "слишком много открытых мсп" }) });
  }
  const urlObj = new URL(grant.url);
  return new Promise((resolve) => {
    let settled = false;
    let streamId = "";
    let upstream = null;
    const req = http.request({
      hostname: urlObj.hostname,
      port: Number(urlObj.port || 80),
      path: urlObj.pathname + urlObj.search,
      method: "GET",
      headers: {
        Connection: "Upgrade",
        Upgrade: "amadeus-mcp",
        Authorization: "Bearer " + grant.token,
      },
      timeout: 15_000,
    });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      grant.signal?.removeEventListener("abort", onAbort);
      if (streamId) streams.delete(streamId);
      if (upstream && !upstream.destroyed) upstream.destroy();
      resolve(result);
    };
    const onAbort = () => {
      try { req.destroy(); } catch {}
      finish(streamId
        ? { ok: true, closed: true }
        : { ok: false, status: 410, body: JSON.stringify({ ok: false, error: "сессия инструмента завершена" }) });
    };
    grant.signal?.addEventListener("abort", onAbort, { once: true });

    req.on("upgrade", (_res, socket, extraHead) => {
      if (settled || grant.signal?.aborted) {
        socket.destroy();
        return finish({ ok: false, status: 410, body: JSON.stringify({ ok: false, error: "сессия инструмента завершена" }) });
      }
      upstream = socket;
      streamId = randomUUID();
      socket.setTimeout(0);
      const close = () => {
        if (!socket.destroyed) socket.destroy();
        finish({ ok: true, closed: true });
      };
      streams.set(streamId, { upstream: socket, close });
      try {
        notify("open", { streamId, head: extraHead?.length ? extraHead.toString("base64") : "" });
      } catch {
        return close();
      }
      socket.on("data", (chunk) => {
        if (settled) return;
        try {
          for (let pos = 0; pos < chunk.length; pos += MAX_MCP_CHUNK_BYTES) {
            notify("data", chunk.subarray(pos, pos + MAX_MCP_CHUNK_BYTES).toString("base64"));
          }
        } catch {
          close();
        }
      });
      socket.once("end", () => finish({ ok: true, closed: true }));
      socket.once("close", () => finish({ ok: true, closed: true }));
      socket.once("error", () => finish({ ok: true, closed: true }));
    });

    req.on("response", (res) => {
      const chunks = [];
      let total = 0;
      res.on("data", (c) => {
        if (total < 64 * 1024) {
          chunks.push(c);
          total += c.length;
        }
      });
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8") || JSON.stringify({ ok: false, error: `Bridge HTTP ${res.statusCode || 502}` });
        finish({ ok: false, status: res.statusCode || 502, body });
      });
      res.once("error", () => {
        finish({ ok: false, status: res.statusCode || 502, body: JSON.stringify({ ok: false, error: "MCP bridge unavailable" }) });
      });
    });

    req.on("timeout", () => {
      req.destroy();
      finish({ ok: false, status: 504, body: JSON.stringify({ ok: false, error: "MCP bridge timed out" }) });
    });

    req.on("error", (err) => {
      finish({ ok: false, status: 502, body: JSON.stringify({ ok: false, error: err?.message || "MCP bridge unavailable" }) });
    });

    req.end();
  });
}

export function forwardMcpData(streams, { streamId, data } = {}) {
  const entry = streams.get(streamId);
  if (!entry || typeof data !== "string" || data.length > MAX_MCP_DATA_CHARS) return { ok: false };
  if (entry.upstream.destroyed || entry.upstream.writableLength > MAX_MCP_DATA_CHARS) {
    entry.close();
    return { ok: false };
  }
  entry.upstream.write(Buffer.from(data, "base64"));
  return { ok: true };
}

export function forwardMcpClose(streams, { streamId } = {}) {
  streams.get(streamId)?.close();
  return { ok: true };
}

function exposeMcp(link, spec, active, signal, folder) {
  if (!spec) return null;
  const env = { ...spec.envMap };
  const token = Object.keys(env).find(k => k.endsWith("_TOKEN"));
  const url = Object.keys(env).find(k => k.endsWith("_URL"));
  if (!token || !url) throw new Error("некорректный мсп");
  const parsedUrl = new URL(env[url]);
  if (parsedUrl.hostname !== "127.0.0.1") throw new Error("некорректный мсп");
  const handle = randomUUID();
  if (folder) env.AMADEUS_CORE_FILES = "1";
  const upgrade = parsedUrl.pathname === "/internal/pc-mcp";
  link.grants.set(handle, { folder, token: env[token], url: env[url], signal, upgrade });
  active.push(handle);
  env[token] = handle;
  env[url] = "";
  return { name: spec.name, env, url };
}

export function remoteEngine(link, engine, account) {
  const call = (op, args, notify, timeout) => link.call("engine", { engine, op, args }, notify, timeout);
  async function execute(op, options) {
    const { workspaceEnv: ws, attachments, session, sourceSession, ...rest } = options;
    const current = session || sourceSession;
    if (account && current.owner !== account) throw new Error("invalid route");
    const grants = [];
    const controller = new AbortController();
    const trustedNative = Boolean(link.trustedNative);
    const sharedStorage = Boolean(trustedNative && link.sharedStorage);
    const expose = spec => exposeMcp(link, spec, grants, controller.signal,
      !trustedNative && spec === ws.mcpAmadeus && ws.vmRoot
        ? { vmRoot: ws.vmRoot, ownerRoot: ws.ownerRoot, readOnly: current.readOnly } : null);
    try {
      const rawAttachments = attachments || [];
      const sharedAttachments = [];
      const toPack = [];
      for (const att of rawAttachments) {
        if (sharedStorage && att?.absPath) {
          const rel = safeRelWithin(ws.ownerRoot, att.absPath);
          if (rel !== null) {
            sharedAttachments.push({ sharedRelPath: rel, name: att.name, mime: att.mime });
            continue;
          }
        }
        toPack.push(att);
      }
      const trustedWorkspace = trustedNative
        ? {
            allowVm: Boolean(ws.vmRoot),
            allowHost: Boolean(ws.unsandboxed),
            vmRelPath: ws.vmRoot ? safeRelWithin(ws.ownerRoot, ws.vmRoot) : null,
          }
        : undefined;
      const args = { ...rest, session: current, attachments: await packFiles(toPack),
        ...(sharedAttachments.length ? { sharedAttachments } : {}),
        workspace: { workspaceHint: ws.workspaceHint, senderPc: ws.senderPc, mcpCatalog: ws.mcpCatalog,
          mcpPc: expose(ws.mcpPc), mcpAmadeus: expose(ws.mcpAmadeus), mcpUser: ws.mcpUser.map(expose),
          ...(trustedWorkspace ? { trusted: trustedWorkspace } : {}) } };
      const value = await call(op, args, (event, values) => {
        if (event === "onTitle") return link.onTitle?.(current, values[0]);
        if (callbacks.includes(event)) options[event]?.(...values);
      }, op === "runTurn" ? 24 * 3600_000 : 60_000);
      if (op !== "runTurn") return value;
      const { result, files, sharedRefs } = value;
      const unpackRoot = sharedStorage && files?.length
        ? (() => {
            const genDir = path.join(ws.ownerRoot, "generated");
            fs.mkdirSync(genDir, { recursive: true, mode: 0o700 });
            return genDir;
          })()
        : ws.ownerRoot;
      const saved = await unpackFiles(unpackRoot, files);
      const received = new Map(saved.map(f => [f.ref, f.absPath]));
      const generatedPaths = saved.map(f => f.ref);
      if (sharedStorage && Array.isArray(sharedRefs)) {
        for (const item of sharedRefs) {
          if (!item || typeof item.ref !== "string" || typeof item.relPath !== "string") continue;
          const absPath = resolveSharedRel(ws.ownerRoot, item.relPath);
          if (absPath && !received.has(item.ref)) {
            received.set(item.ref, absPath);
            generatedPaths.push(item.ref);
          }
        }
      }
      return { ...result, generatedPaths, received };
    } finally {
      controller.abort();
      for (const handle of grants) link.grants.delete(handle);
    }
  }
  return {
    maxConcurrency: link.capacity,
    listModels() {
      const cached = link.models.get(engine);
      if (cached && cached.until > Date.now()) return cached.promise;
      const promise = call("listModels", {}).catch(error => { link.models.delete(engine); throw error; });
      link.models.set(engine, { promise, until: Date.now() + 60_000 });
      return promise;
    },
    getRateLimits: options => call("getRateLimits", options),
    runTurn: opts => execute("runTurn", opts),
    readContextUsage: opts => execute("readContextUsage", opts),
    forkSession: opts => execute("forkSession", opts),
    rewindSession: opts => execute("rewindSession", opts),
    abortTurn: key => call("abortTurn", { key }),
    answerQuestion: (key, payload) => call("answerQuestion", { key, payload }),
    pauseWatchdog: key => call("pauseWatchdog", { key }).catch(() => {}),
    resumeWatchdog: key => call("resumeWatchdog", { key }).catch(() => {}),
  };
}
