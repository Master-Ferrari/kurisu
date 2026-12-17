import http from "node:http";
import { once } from "node:events";
import path from "node:path";
import { callbacks, channel } from "../amadeus-chat-api/node-wire.mjs";
import { packFiles, unpackFiles } from "../amadeus-chat-api/node-files.mjs";
import { extractMarkdownMediaRefs, stripMediaDirectives } from "../amadeus-chat-api/media-store.mjs";
import { isValidOwner } from "../amadeus-chat-api/user-scope.mjs";
import {
  PC_MCP_SCRIPT, USER_MCP_BRIDGE_SCRIPT, resolveExecutionWorkspace, hostFilePath,
} from "../amadeus-chat-api/sandbox.mjs";

function bindMcp(spec, port) {
  if (!spec) return null;
  const envMap = { ...spec.env, [spec.url]: "http://127.0.0.1:" + port + "/tool" };
  const script = envMap.AMADEUS_USER_MCP_TOKEN ? USER_MCP_BRIDGE_SCRIPT : PC_MCP_SCRIPT;
  return { name: spec.name, command: process.execPath, args: [script], envMap,
    envList: Object.entries(envMap).map(([name, value]) => ({ name, value })) };
}

async function outputs(result, mounts) {
  const { paths, cleanText } = stripMediaDirectives(result.text || "");
  const refs = new Set([...paths, ...extractMarkdownMediaRefs(cleanText).map(x => x.path),
    ...(result.generatedPaths || [])]);
  const files = [];
  for (const ref of refs) {
    if (typeof ref !== "string" || !ref.startsWith("/repo/")) continue;
    const absPath = hostFilePath(mounts, ref, true);
    if (absPath) files.push({ ref, name: path.basename(ref), absPath });
  }
  return packFiles(files);
}

export async function serveNode(socket, { id, engines, userBase, titles, closed, shared = false, version, update, withActivity = fn => fn() }, containerOwner = null) {
  // Local CLI subprocesses use their normal stdio MCP bridge. Only a scoped
  // handle, never a Core credential, crosses the connection.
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
  const link = channel(socket, (method, params, notify) => {
    if (method === "update" && update) return update(params);
    return withActivity(() => handle(method, params, notify));
  }, () => {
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
    const env = containerOwner !== null && !shared
      ? { cwd: "/repo", ownerRoot: "/repo", extraBindDirs: [], unsandboxed: false,
          mounts: [{ host: "/repo", guest: "/repo" }] }
      : resolveExecutionWorkspace({ session: { ...session, workspace: { mode: "none" } }, userBase });
    if (shared && (env.unsandboxed || !env.mounts.some(m => m.guest === "/repo" && m.host === env.ownerRoot))) {
      throw new Error("isolated workspace required");
    }
    const port = proxy.address().port;
    const workspaceEnv = { ...env, workspaceHint: workspace.workspaceHint, senderPc: workspace.senderPc,
      mcpCatalog: workspace.mcpCatalog, mcpPc: bindMcp(workspace.mcpPc, port),
      mcpAmadeus: bindMcp(workspace.mcpAmadeus, port), mcpUser: workspace.mcpUser.map(x => bindMcp(x, port)) };
    if (op !== "runTurn") return adapter[op]({ ...opts, session, sourceSession: session, workspaceEnv });
    const localFiles = await unpackFiles(env.ownerRoot, attachments);
    const handlers = Object.fromEntries(callbacks.map(event => [event, (...values) => notify(event, values)]));
    const titleKeys = new Set();
    function track(thread) {
      if (!thread) return;
      const key = JSON.stringify([engine, session.owner, thread]);
      titleKeys.add(key);
      titles.set(key, title => notify("onTitle", [title]));
    }
    track(session.engineThreadId);
    try {
      const result = await adapter.runTurn({ ...opts, session, workspaceEnv, attachments: localFiles, ...handlers,
        onThreadReady(info) { track(info.engineThreadId); handlers.onThreadReady(info); } });
      return { result, files: await outputs(result, env.mounts) };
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
