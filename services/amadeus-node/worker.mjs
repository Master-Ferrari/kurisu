import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import { once } from "node:events";
import path from "node:path";
import { callbacks, channel, createTurnLimitTracker, droppableCallbacks } from "../amadeus-chat-api/node-wire.mjs";
import { packFiles, unpackFiles } from "../amadeus-chat-api/node-files.mjs";
import { extractMarkdownMediaRefs, stripMediaDirectives } from "../amadeus-chat-api/media-store.mjs";
import { isValidOwner } from "../amadeus-chat-api/user-scope.mjs";
import {
  PC_MCP_SCRIPT, USER_MCP_BRIDGE_SCRIPT, ensureOwnerWorkspaceDir, resolveExecutionWorkspace, hostFilePath,
} from "../amadeus-chat-api/sandbox.mjs";

function isSubpathOrSame(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function resolveSafeOwnerSubpath(ownerRoot, relPath, { allowRoot = true } = {}) {
  if (typeof relPath !== "string" || relPath.includes("\0")) return null;
  const clean = relPath.trim().replace(/\\/g, "/");
  if (!clean || clean === ".") return allowRoot ? fs.realpathSync(ownerRoot) : null;
  if (path.isAbsolute(clean)) return null;
  try {
    const rootReal = fs.realpathSync(ownerRoot);
    const candidate = path.resolve(rootReal, clean);
    const real = fs.realpathSync(candidate);
    if (!isSubpathOrSame(rootReal, real)) return null;
    if (!allowRoot && real === rootReal) return null;
    return real;
  } catch {
    return null;
  }
}

function isEngineGeneratedFile(absPath) {
  if (!absPath || !path.isAbsolute(absPath)) return false;
  try {
    const real = fs.realpathSync(absPath);
    const stat = fs.statSync(real);
    if (!stat.isFile() || stat.size <= 0) return false;
    const codexGenRoot = path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "generated_images");
    const agyBrainRoot = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
    for (const root of [codexGenRoot, agyBrainRoot]) {
      try {
        const rootReal = fs.realpathSync(root);
        if (real !== rootReal && isSubpathOrSame(rootReal, real)) return true;
      } catch {}
    }
  } catch {}
  return false;
}

function bindMcp(spec, port) {
  if (!spec) return null;
  const envMap = { ...spec.env, [spec.url]: "http://127.0.0.1:" + port + "/tool" };
  const script = envMap.AMADEUS_USER_MCP_TOKEN ? USER_MCP_BRIDGE_SCRIPT : PC_MCP_SCRIPT;
  return { name: spec.name, command: process.execPath, args: [script], envMap,
    envList: Object.entries(envMap).map(([name, value]) => ({ name, value })) };
}

async function outputs(result, env, { trustedNative = false, sharedStorage = false } = {}) {
  const { paths, cleanText } = stripMediaDirectives(result.text || "");
  const generatedSet = new Set((result.generatedPaths || []).filter(p => typeof p === "string"));
  const refs = new Set([...paths, ...extractMarkdownMediaRefs(cleanText).map(x => x.path), ...generatedSet]);
  const files = [];
  const sharedRefs = [];
  let ownerRootReal = "";
  if (sharedStorage && env.ownerRoot) {
    try { ownerRootReal = fs.realpathSync(env.ownerRoot); } catch {}
  }
  for (const ref of refs) {
    if (typeof ref !== "string") continue;
    let absPath = null;
    if (ref.startsWith("/repo/")) {
      absPath = hostFilePath(env.mounts, ref, true);
      if (!absPath && env.unsandboxed && ownerRootReal) {
        absPath = resolveSafeOwnerSubpath(ownerRootReal, ref.slice("/repo/".length), { allowRoot: false });
      }
    } else if (trustedNative && generatedSet.has(ref) && isEngineGeneratedFile(ref)) {
      absPath = fs.realpathSync(ref);
    } else if (sharedStorage && env.unsandboxed && ownerRootReal && path.isAbsolute(ref)) {
      try {
        const real = fs.realpathSync(ref);
        if (real !== ownerRootReal && isSubpathOrSame(ownerRootReal, real)) absPath = real;
      } catch {}
    }
    if (!absPath) continue;
    if (sharedStorage && ownerRootReal && absPath !== ownerRootReal && isSubpathOrSame(ownerRootReal, absPath)) {
      const relPath = path.relative(ownerRootReal, absPath).split(path.sep).join("/");
      sharedRefs.push({ ref, relPath });
    } else {
      files.push({ ref, name: path.basename(absPath), absPath });
    }
  }
  return { files: await packFiles(files), ...(sharedRefs.length ? { sharedRefs } : {}) };
}

export async function serveNode(socket, { id, engines, userBase, titles, closed, shared = false, trustedNative = false, sharedStorage = false, allowHost = false, hostOwners = null, version, update, withActivity = fn => fn() }, containerOwner = null) {
  if (trustedNative && (id !== "nd1" || !shared || containerOwner !== null)) {
    throw new Error("trustedNative is only allowed for shared native nd1");
  }
  if (sharedStorage && !trustedNative) {
    throw new Error("sharedStorage requires trustedNative");
  }
  // Local CLI subprocesses use their normal stdio MCP bridge. Only a scoped
  // handle, never a Core credential, crosses the connection.
  const upgradeSockets = new Set();
  const proxy = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/tool") return res.writeHead(403).end();
    try {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 8 * 1024 * 1024) return res.writeHead(413).end();
      }
      const handle = req.headers.authorization?.replace(/^Bearer /, "");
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
    const { session, workspace, attachments, sharedAttachments, ...opts } = args;
    if (!isValidOwner(session.owner) || session.nodeId !== id || session.engine !== engine ||
        (!shared && containerOwner !== null && session.owner !== containerOwner)) {
      throw new Error("invalid route");
    }
    // Resolve all paths locally. Never accept bind mounts or an executable from Core.
    // Only owner-only Docker mode runs directly in the original /repo.
    let env;
    let hostPermitted = false;
    if (containerOwner !== null && !shared) {
      env = { cwd: "/repo", ownerRoot: "/repo", extraBindDirs: [], unsandboxed: false,
        mounts: [{ host: "/repo", guest: "/repo" }] };
    } else if (trustedNative) {
      const ownerRoot = ensureOwnerWorkspaceDir(session.owner, userBase);
      const trusted = workspace?.trusted || {};
      hostPermitted = Boolean(
        allowHost && trusted.allowHost &&
        (!Array.isArray(hostOwners) || hostOwners.includes(String(session.owner)))
      );
      const wsItems = [];
      if (trusted.allowVm) {
        const rel = typeof trusted.vmRelPath === "string" ? trusted.vmRelPath : ".";
        const targetAbs = resolveSafeOwnerSubpath(ownerRoot, rel, { allowRoot: true });
        if (targetAbs) {
          const cleanRel = path.relative(fs.realpathSync(ownerRoot), targetAbs).split(path.sep).join("/") || ".";
          wsItems.push({ mode: "vm", rootId: "personal", relPath: cleanRel, absPath: targetAbs });
        }
      }
      if (hostPermitted) {
        wsItems.push({ mode: "host", name: "vm Amadeus" });
      }
      const effectiveWorkspace = wsItems.length === 0 ? { mode: "none" }
        : wsItems.length === 1 ? wsItems[0] : { mode: "multi", items: wsItems };
      env = resolveExecutionWorkspace({
        session: { ...session, workspace: effectiveWorkspace },
        userBase,
        isAdmin: hostPermitted,
      });
    } else {
      env = resolveExecutionWorkspace({ session: { ...session, workspace: { mode: "none" } }, userBase });
    }
    if (shared && !hostPermitted && (env.unsandboxed || !env.mounts.some(m => m.guest === "/repo" && m.host === env.ownerRoot))) {
      throw new Error("isolated workspace required");
    }
    const port = proxy.address().port;
    let workspaceHint = workspace.workspaceHint;
    if (hostPermitted && env.unsandboxed && typeof workspaceHint === "string") {
      workspaceHint = workspaceHint.replace(
        /(\[Amadeus host VM workspace \(vm Amadeus\): )[^.\n]+/,
        `$1${env.cwd}`
      );
    }
    const workspaceEnv = { ...env, workspaceHint, senderPc: workspace.senderPc,
      mcpCatalog: workspace.mcpCatalog, mcpPc: bindMcp(workspace.mcpPc, port),
      mcpAmadeus: bindMcp(workspace.mcpAmadeus, port), mcpUser: workspace.mcpUser.map(x => bindMcp(x, port)) };
    if (op !== "runTurn") return adapter[op]({ ...opts, session, sourceSession: session, workspaceEnv });
    const sharedLocalFiles = [];
    if (sharedStorage && Array.isArray(sharedAttachments)) {
      for (const att of sharedAttachments) {
        if (!att || typeof att.sharedRelPath !== "string") continue;
        const absPath = resolveSafeOwnerSubpath(env.ownerRoot, att.sharedRelPath, { allowRoot: false });
        if (absPath) {
          sharedLocalFiles.push({ absPath, name: att.name || path.basename(absPath), mime: att.mime || "" });
        }
      }
    }
    const unpackedFiles = await unpackFiles(env.ownerRoot, attachments);
    const localFiles = [...sharedLocalFiles, ...unpackedFiles];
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
      const out = await outputs(mergedResult, env, { trustedNative, sharedStorage });
      return { result: mergedResult, ...out };
    } finally {
      for (const key of titleKeys) titles.delete(key);
    }
  }
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  await link.call("hello", { id, shared, version, engines: Object.keys(engines), capacity: engines.agy?.maxConcurrency,
    flexibleAgy: engines.agy?.flexibleAgy === true,
    ...(trustedNative ? { trustedNative: true } : {}),
    ...(sharedStorage ? { sharedStorage: true } : {}) });
  return link;
}
