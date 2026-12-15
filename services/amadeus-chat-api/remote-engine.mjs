import { coreFiles } from "./core-files.mjs";
import { randomUUID } from "node:crypto";
import { callbacks } from "./node-wire.mjs";
import { packFiles, unpackFiles } from "./node-files.mjs";

// Only URLs and credentials minted by Core are accepted. The node sees opaque,
// turn-scoped handles and cannot choose the HTTP destination or headers.
export async function forwardTool(grants, { handle, body }) {
  const grant = grants.get(handle);
  if (!grant || typeof body !== "string") throw new Error("нет доступа к инструменту");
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

function exposeMcp(link, spec, active, signal, folder) {
  if (!spec) return null;
  const env = { ...spec.envMap };
  const token = Object.keys(env).find(k => k.endsWith("_TOKEN"));
  const url = Object.keys(env).find(k => k.endsWith("_URL"));
  if (!token || !url || new URL(env[url]).hostname !== "127.0.0.1") throw new Error("некорректный мсп");
  const handle = randomUUID();
  if (folder) env.AMADEUS_CORE_FILES = "1";
  link.grants.set(handle, { folder, token: env[token], url: env[url], signal });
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
    const expose = spec => exposeMcp(link, spec, grants, controller.signal,
      spec === ws.mcpAmadeus && ws.vmRoot
        ? { vmRoot: ws.vmRoot, ownerRoot: ws.ownerRoot, readOnly: current.readOnly } : null);
    try {
      const args = { ...rest, session: current, attachments: await packFiles(attachments || []),
        workspace: { workspaceHint: ws.workspaceHint, senderPc: ws.senderPc, mcpCatalog: ws.mcpCatalog,
          mcpPc: expose(ws.mcpPc), mcpAmadeus: expose(ws.mcpAmadeus), mcpUser: ws.mcpUser.map(expose) } };
      const value = await call(op, args, (event, values) => {
        if (event === "onTitle") return link.onTitle?.(current, values[0]);
        if (callbacks.includes(event)) options[event]?.(...values);
      }, op === "runTurn" ? 24 * 3600_000 : 60_000);
      if (op !== "runTurn") return value;
      const { result, files } = value;
      const saved = await unpackFiles(ws.ownerRoot, files);
      return { ...result, generatedPaths: saved.map(f => f.ref),
        received: new Map(saved.map(f => [f.ref, f.absPath])) };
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
