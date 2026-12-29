import http from "node:http";
import path from "node:path";
import { open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const defaultDir = process.env.HUB_ROOT || "/releases";
const ALLOWED_FILES = new Set([
  "/v1/index.json",
  "/v1/beta/index.json",
  "/v1/public.pem",
  "/core/install.sh",
  "/core/beta/install.sh",
  "/node/install.sh",
  "/node/beta/install.sh",
  "/workspace/install.sh",
  "/workspace/beta/install.sh",
]);

export function createHubServer({
  root = defaultDir,
  headersTimeout = 10_000,
  requestTimeout = 60_000,
  socketTimeout = 60_000,
  responseDeadlineMs = 300_000,
} = {}) {
  const server = http.createServer(
    {
      headersTimeout,
      requestTimeout,
      keepAliveTimeout: 5_000,
    },
    async (req, res) => {
      const immutable = /^\/v1\/[a-f0-9]{64}$/.test(req.url);
      const file = req.url === "/" ? "/v1/index.json" : req.url;
      if (!["HEAD", "GET"].includes(req.method) || (!immutable && !ALLOWED_FILES.has(file))) {
        res.writeHead(404).end();
        return;
      }
      let handle = null;
      const deadline = setTimeout(() => {
        res.destroy();
      }, immutable ? responseDeadlineMs : Math.min(requestTimeout, responseDeadlineMs));
      deadline.unref();
      try {
        handle = await open(root + file, "r");
        const st = await handle.stat();
        if (!st.isFile()) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, {
          "content-length": st.size,
          "content-type": immutable ? "application/octet-stream" : /\.(pem|sh)$/.test(file) ? "text/plain" : "application/json",
          "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-store",
          "x-content-type-options": "nosniff",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        if (res.destroyed || res.writableEnded) return;
        await pipeline(handle.createReadStream({ autoClose: true }), res);
      } catch {
        if (!res.headersSent) res.writeHead(404).end();
        else res.destroy();
      } finally {
        clearTimeout(deadline);
        await handle?.close().catch(() => {});
      }
    }
  );
  server.on("connection", (socket) => {
    socket.setTimeout(socketTimeout);
    socket.on("timeout", () => socket.destroy());
  });
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createHubServer().listen(8080, "0.0.0.0");
}

