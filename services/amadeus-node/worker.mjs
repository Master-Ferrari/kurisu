import http from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import {
  callbacks, channel, createTurnLimitTracker, droppableCallbacks,
  PLUGIN_UPLOAD_MAX_BYTES, PLUGIN_UPLOAD_CHUNK_BYTES, PLUGIN_UPLOAD_PATHS,
} from "../amadeus-chat-api/node-wire.mjs";
import { packFiles, unpackFiles } from "../amadeus-chat-api/node-files.mjs";
import { extractMarkdownMediaRefs, stripMediaDirectives } from "../amadeus-chat-api/media-store.mjs";
import { isValidOwner } from "../amadeus-chat-api/user-scope.mjs";
import {
  PC_MCP_SCRIPT, USER_MCP_BRIDGE_SCRIPT, resolveExecutionWorkspace, hostFilePath,
} from "../amadeus-chat-api/sandbox.mjs";

// Keep the HTTP body binary and let Core pull it at the speed of the upstream request.
async function* pluginUploadChunks(req) {
  let parts = [], length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    let offset = 0;
    while (offset < chunk.length) {
      const count = Math.min(chunk.length - offset, PLUGIN_UPLOAD_CHUNK_BYTES - length);
      parts.push(chunk.subarray(offset, offset + count));
      offset += count;
      length += count;
      if (length === PLUGIN_UPLOAD_CHUNK_BYTES) {
        yield Buffer.concat(parts, length).toString("base64");
        parts = [];
        length = 0;
      }
    }
  }
  if (length) yield Buffer.concat(parts, length).toString("base64");
}

function bindMcp(spec, port) {
  if (!spec) return null;
  const envMap = { ...spec.env, [spec.url]: "http://127.0.0.1:" + port + "/tool" };
  const script = envMap.AMADEUS_USER_MCP_TOKEN ? USER_MCP_BRIDGE_SCRIPT : PC_MCP_SCRIPT;
  return { name: spec.name, command: process.execPath, args: [script], envMap,
    envList: Object.entries(envMap).map(([name, value]) => ({ name, value })) };
}

async function outputs(result, env) {
  const { paths, cleanText } = stripMediaDirectives(result.text || "");
  const generatedSet = new Set((result.generatedPaths || []).filter(p => typeof p === "string"));
  const refs = new Set([...paths, ...extractMarkdownMediaRefs(cleanText).map(x => x.path), ...generatedSet]);
  const files = [];
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref.startsWith("/repo/")) continue;
    const absPath = hostFilePath(env.mounts, ref, true);
    if (absPath) {
      files.push({ ref, name: path.basename(absPath), absPath });
    }
  }
  return { files: await packFiles(files) };
}

export async function serveNode(socket, { id, engines, userBase, titles, closed, shared = false, version, update, withActivity = fn => fn() }, containerOwner = null) {
  // Local CLI subprocesses use their normal stdio MCP bridge. Only a scoped
  // handle, never a Core credential, crosses the connection.
  const upgradeSockets = new Set();
  const uploads = new Map();
  const proxy = http.createServer(async (req, res) => {
    const [pathname] = req.url.split("?", 1);
    const upload = PLUGIN_UPLOAD_PATHS.includes(pathname);
    if (req.method !== "POST" || (req.url !== "/tool" && !upload)) return res.writeHead(403).end();
    const handle = req.headers.authorization?.replace(/^Bearer /, "");
    try {
      if (upload) {
        const size = Number(req.headers["content-length"]);
        if (!Number.isSafeInteger(size) || size < 1 || size > PLUGIN_UPLOAD_MAX_BYTES) {
          return res.writeHead(413).end('{"ok":false,"error":"Invalid plugin upload size"}');
        }
        const uploadId = randomUUID();
        const search = req.url.slice(pathname.length);
        uploads.set(uploadId, pluginUploadChunks(req));
        try {
          const response = await link.call("plugin-upload", { handle, pathname, search, uploadId, size }, null, 90_000);
          return res.writeHead(response.status, { "content-type": "application/json" }).end(response.body);
        } finally {
          const chunks = uploads.get(uploadId);
          uploads.delete(uploadId);
          await chunks.return();
        }
      }
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 8 * 1024 * 1024) return res.writeHead(413).end();
      }
      const response = await link.call("tool", { handle, body }, null, 7200_000);
      res.writeHead(response.status, { "content-type": "application/json" }).end(response.body);
    } catch { res.writeHead(502).end('{"error":"tool unavailable"}'); }
  });
  proxy.on("upgrade", (req, socket, head) => {
    const reject = (status, body = '{"error":"tool unavailable"}') => {
      if (socket.destroyed) return;
      socket.end(
        `HTTP/1.1 ${status} Error\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`
      );
    };
    const handle = req.headers.authorization?.replace(/^Bearer /, "");
    if (req.method !== "GET" || req.url !== "/tool" ||
        String(req.headers.upgrade || "").toLowerCase() !== "amadeus-mcp" || !handle) {
      return reject(403, '{"error":"forbidden"}');
    }
    upgradeSockets.add(socket);
    let opened = false;
    let closed = false;
    let streamId = "";
    const pendingChunks = head?.length ? [head] : [];
    let sendChain = Promise.resolve();
    const sendChunk = (buf) => {
      for (let pos = 0; pos < buf.length; pos += 256 * 1024) {
        const part = buf.subarray(pos, pos + 256 * 1024).toString("base64");
        sendChain = sendChain.then(() => {
          if (closed || !streamId) return;
          return link.call("mcp-data", { streamId, data: part }, null, 30_000).then((res) => {
            if (res?.ok === false && !socket.destroyed) socket.destroy();
          }, () => {
            if (!socket.destroyed) socket.destroy();
          });
        });
      }
    };
    const onLocalClose = () => {
      upgradeSockets.delete(socket);
      if (closed) return;
      closed = true;
      if (streamId) {
        const sid = streamId;
        sendChain.finally(() => link.call("mcp-close", { streamId: sid }).catch(() => {}));
      }
    };
    socket.on("data", (chunk) => {
      if (closed) return;
      if (opened) sendChunk(chunk);
      else pendingChunks.push(chunk);
    });
    socket.once("close", onLocalClose);
    socket.once("error", () => {
      if (!socket.destroyed) socket.destroy();
      onLocalClose();
    });
    link.call("mcp-open", { handle }, (event, value) => {
      if (event === "open") {
        streamId = typeof value?.streamId === "string" ? value.streamId : "";
        if (!streamId || closed || socket.destroyed) {
          if (streamId) link.call("mcp-close", { streamId }).catch(() => {});
          return;
        }
        opened = true;
        socket.setTimeout(0);
        socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: amadeus-mcp\r\n\r\n");
        if (typeof value.head === "string" && value.head) {
          socket.write(Buffer.from(value.head, "base64"));
        }
        for (const buf of pendingChunks) sendChunk(buf);
        pendingChunks.length = 0;
      } else if (event === "data" && opened && !closed && !socket.destroyed && typeof value === "string") {
        socket.write(Buffer.from(value, "base64"));
      }
    }, 24 * 3600_000).then((res) => {
      if (!opened) {
        reject(Number(res?.status) || 502, typeof res?.body === "string" ? res.body : '{"error":"tool unavailable"}');
      } else if (!socket.destroyed) {
        socket.end();
      }
    }, () => {
      if (!opened) reject(502);
      else if (!socket.destroyed) socket.destroy();
    });
  });
  const link = channel(socket, (method, params, notify) => {
    if (method === "update" && update) return update(params);
    if (method === "plugin-upload-read") {
      const chunks = uploads.get(params.uploadId);
      if (!chunks) throw new Error("Unknown plugin upload");
      return chunks.next().then(part => part.value);
    }
    return withActivity(() => handle(method, params, notify));
  }, () => {
    for (const s of upgradeSockets) s.destroy();
    upgradeSockets.clear();
    proxy.close();
    proxy.closeAllConnections();
    closed?.();
  });
  async function handle(method, { engine, op, args }, notify) {
    if (method !== "engine" || !Object.hasOwn(engines, engine)) throw new Error("unknown engine");
    const adapter = engines[engine];
    switch (op) {
      case "listModels": return adapter.listModels();
      case "getRateLimits": return adapter.getRateLimits(args);
      case "abortTurn": return adapter.abortTurn(args.key);
      case "answerQuestion": return adapter.answerQuestion(args.key, args.payload);
      case "pauseWatchdog": case "resumeWatchdog": return adapter[op]?.(args.key);
      case "runTurn": case "readContextUsage": case "forkSession": case "rewindSession": break;
      default: throw new Error("unknown operation");
    }
    const { session, workspace, attachments, ...opts } = args;
    if (!isValidOwner(session.owner) || session.nodeId !== id || session.engine !== engine ||
        (!shared && containerOwner !== null && session.owner !== containerOwner)) {
      throw new Error("invalid route");
    }
    // Resolve all paths locally. Never accept bind mounts or an executable from Core.
    // Only owner-only Docker mode runs directly in the original /repo.
    let env;
    if (containerOwner !== null && !shared) {
      env = { cwd: "/repo", ownerRoot: "/repo", extraBindDirs: [], unsandboxed: false,
        mounts: [{ host: "/repo", guest: "/repo" }] };
    } else {
      env = resolveExecutionWorkspace({ session: { ...session, workspace: { mode: "none" } }, userBase });
    }
    if (shared && (env.unsandboxed || !env.mounts.some(m => m.guest === "/repo" && m.host === env.ownerRoot))) {
      throw new Error("isolated workspace required");
    }
    const port = proxy.address().port;
    const workspaceEnv = { ...env, workspaceHint: workspace.workspaceHint, senderPc: workspace.senderPc,
      mcpCatalog: workspace.mcpCatalog, mcpPc: bindMcp(workspace.mcpPc, port),
      mcpAmadeus: bindMcp(workspace.mcpAmadeus, port), mcpUser: (workspace.mcpUser || []).map(x => bindMcp(x, port)) };
    if (op !== "runTurn") return adapter[op]({ ...opts, session, sourceSession: session, workspaceEnv });
    const localFiles = await unpackFiles(env.ownerRoot, attachments);
    const wireTracker = createTurnLimitTracker();
    let lastDropWarnAt = 0;
    const safeNotify = (event, values) => {
      try {
        const res = notify(event, values, { droppable: droppableCallbacks.has(event) });
        if (res?.dropped && (res.reason === "backpressure" || res.reason === "oversize")) {
          wireTracker.recordWireDrop(res.reason, event, res.bytes);
          const now = Date.now();
          if (now - lastDropWarnAt > 5000) {
            lastDropWarnAt = now;
            console.warn(`[amadeus-node] dropped ${event} (${res.reason}, bytes=${res.bytes || 0}, session=${session.key})`);
          }
        }
      } catch {
        // Never allow a wire notification failure to throw synchronously out of an engine listener
        // and crash the shared node worker for other active sessions.
      }
    };
    const handlers = Object.fromEntries(callbacks.map(event => [event, (...values) => safeNotify(event, values)]));
    const titleKeys = new Set();
    function track(thread) {
      if (!thread) return;
      const key = JSON.stringify([engine, session.owner, thread]);
      titleKeys.add(key);
      titles.set(key, title => safeNotify("onTitle", [title]));
    }
    track(session.engineThreadId);
    try {
      const result = await adapter.runTurn({ ...opts, session, workspaceEnv, attachments: localFiles, ...handlers,
        onThreadReady(info) { track(info.engineThreadId); handlers.onThreadReady(info); } });
      const wireNotices = wireTracker.getNotices();
      const mergedResult = wireNotices.length
        ? { ...result, limitNotices: [...(Array.isArray(result?.limitNotices) ? result.limitNotices : []), ...wireNotices] }
        : result;
      const out = await outputs(mergedResult, env);
      return { result: mergedResult, ...out };
    } finally {
      for (const key of titleKeys) titles.delete(key);
    }
  }
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  await link.call("hello", { id, shared, version, engines: Object.keys(engines), capacity: engines.agy?.maxConcurrency,
    flexibleAgy: engines.agy?.flexibleAgy === true });
  return link;
}
