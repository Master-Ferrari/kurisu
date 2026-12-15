import fs from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { execFileSync } from "node:child_process";
import { credentials, protocol } from "../../amadeus-chat-api/node-wire.mjs";

process.umask(0o077);
const id = process.env.NODE_ID;
if (!/^nd[1-9]\d{0,5}$/.test(id) || id === "nd1") throw new Error("invalid remote NODE_ID");
const key = "/identity/node.key";
const command = process.argv[2] || "connect";
if (command === "request") {
  if (!fs.existsSync(key)) {
    const pem = execFileSync("openssl", ["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"]);
    fs.writeFileSync(key, pem, { mode: 0o600, flag: "wx" });
  }
  const csr = execFileSync("openssl", ["req", "-new", "-key", key, "-subj", "/CN=" + id]);
  fs.writeSync(1, csr);
  process.exit(0);
}
if (command !== "connect") throw new Error("expected request or connect");
const host = process.env.CORE_HOST;
const port = Number(process.env.CORE_PORT);
const servername = process.env.CORE_SERVERNAME || host;
if (!host || !servername || net.isIP(servername) || !Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error("set CORE_HOST, CORE_PORT and a DNS name for CORE_SERVERNAME");
}
const params = { ...credentials({ key, cert: "/certs/node.crt", ca: "/certs/ca.crt" }), host, port, servername };
tls.createSecureContext(params);
const path = "/channel/node.sock";
fs.rmSync(path, { force: true });
let busy = false;
net.createServer(local => {
  if (busy) return local.destroy();
  busy = true;
  const remote = tls.connect(params);
  const timer = setTimeout(() => remote.destroy(), 15000);
  const end = () => { local.destroy(); remote.destroy(); };
  local.on("error", end);
  local.once("close", end);
  remote.once("close", () => {
    clearTimeout(timer);
    busy = false;
    local.destroy();
  });
  remote.on("error", err => { console.error("TLS:", err.code || err.message); end(); });
  remote.once("secureConnect", () => {
    clearTimeout(timer);
    if (remote.alpnProtocol !== protocol) return end();
    local.pipe(remote).pipe(local);
  });
}).listen(path, () => console.log("ready", id));
