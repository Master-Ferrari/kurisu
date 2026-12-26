import http from "node:http";
import { open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

const dir = process.env.HUB_ROOT || "/releases";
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
http.createServer(async (req, res) => {
  const immutable = /^\/v1\/[a-f0-9]{64}$/.test(req.url);
  const file = req.url === "/" ? "/v1/index.json" : req.url;
  if (!["HEAD", "GET"].includes(req.method) || (!immutable && !ALLOWED_FILES.has(file))) {
    res.writeHead(404).end();
    return;
  }
  try {
    const handle = await open(dir + file);
    res.writeHead(200, {
      "content-length": (await handle.stat()).size,
      "content-type": immutable ? "application/octet-stream" : /\.(pem|sh)$/.test(file) ? "text/plain" : "application/json",
      "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-store",
      "x-content-type-options": "nosniff",
    });
    if (req.method === "HEAD") { await handle.close(); res.end(); }
    else await pipeline(handle.createReadStream(), res);
  } catch {
    if (!res.headersSent) res.writeHead(404).end();
    else res.destroy();
  }
}).listen(8080, "0.0.0.0");
