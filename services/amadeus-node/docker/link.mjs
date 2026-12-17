import fs from "node:fs";
import net from "node:net";
import { randomBytes, createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

// Only this service mounts /identity. The engine gets the public binding
// and a local socket, never the key or the HTTP session.
process.umask(0o077);
const configPath = "/identity/node.json";
const pendingPath = "/identity/pending.json";
const bindingPath = "/channel/binding.json";
const socketPath = "/channel/node.sock";
const read = path => JSON.parse(fs.readFileSync(path, "utf8"));
function save(path, value) {
  fs.writeFileSync(path + ".tmp", JSON.stringify(value), { mode: 0o600 });
  if (path === bindingPath) fs.chmodSync(path + ".tmp", 0o640);
  fs.renameSync(path + ".tmp", path);
}
function publish({ id, owner }) { save(bindingPath, { id, owner }); }

async function pair() {
  if (fs.existsSync(configPath)) throw new Error("нода уже подключена");
  const input = fs.readFileSync(0, "utf8").trim();
  const match = /^(https:\/\/[^/?#\s@]+)\/#?(node_[\w-]{43})$/.exec(input);
  if (!match) throw new Error("вставьте адрес и токен одной строкой");
  const origin = new URL(match[1]).origin;
  const token = match[2];
  const digest = createHash("sha256").update(input).digest("hex");
  const pending = fs.existsSync(pendingPath) && read(pendingPath);
  const key = pending?.digest === digest ? pending.key : randomBytes(32).toString("base64url");
  save(pendingPath, { digest, key });
  const res = await fetch(origin + "/app/node/v4/pair", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "content-type": "application/json" }, body: JSON.stringify({ token, key }),
  });
  if (!res.ok) throw new Error(res.status === 403 ? "приглашение недействительно или истекло" : "ошибка подключения " + res.status);
  const { id, owner } = await res.json();
  if (!/^nd[1-9]\d{0,5}$/.test(id) || id === "nd1" || !/^[1-9]\d{0,18}$/.test(owner)) {
    throw new Error("неверный ответ core");
  }
  const config = { id, owner, origin, key };
  fs.writeFileSync(configPath, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  fs.rmSync(pendingPath, { force: true });
  publish(config);
  console.log("зарегистрирована " + id);
}

async function connect(local) {
  const { origin, key } = read(configPath);
  const abort = new AbortController();
  local.once("close", () => abort.abort());
  const timer = setTimeout(() => abort.abort(), 15000);
  try {
    const res = await fetch(origin + "/app/node/v4/connect", {
      method: "POST", redirect: "error", signal: abort.signal,
      headers: { authorization: "Bearer " + key },
    });
    clearTimeout(timer);
    const session = res.headers.get("x-node-session");
    if (!res.ok || !/^[\w-]{43}$/.test(session)) throw new Error("core " + res.status);
    let seq = 0;
    async function upload() {
      for await (const chunk of local) {
        for (let pos = 0; pos < chunk.length; pos += 1024 * 1024) {
          const response = await fetch(origin + "/app/node/v4/data", {
            method: "POST", redirect: "error", body: chunk.subarray(pos, pos + 1024 * 1024),
            headers: { authorization: "Bearer " + session, "x-node-sequence": String(seq++) },
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]),
          });
          if (!response.ok) throw new Error("core " + response.status);
        }
      }
    }
    await Promise.race([pipeline(Readable.fromWeb(res.body), local), upload()]);
  } finally {
    clearTimeout(timer);
    abort.abort();
    local.destroy();
  }
}

if (process.argv[2] === "pair") {
  try { await pair(); }
  catch (err) {
    console.error(err instanceof TypeError || err instanceof SyntaxError ? "проверьте адрес и доступность core" : err.message);
    process.exitCode = 1;
  }
} else {
  if (fs.existsSync(configPath)) publish(read(configPath));
  else fs.rmSync(bindingPath, { force: true });
  fs.rmSync(socketPath, { force: true });
  let busy = false;
  net.createServer(local => {
    local.on("error", () => local.destroy());
    if (busy || !fs.existsSync(configPath)) return local.destroy();
    busy = true;
    connect(local).catch(err => console.error("соединение закрыто", err.message))
      .finally(() => { busy = false; local.destroy(); });
  }).listen(socketPath, () => fs.chmodSync(socketPath, 0o660));
}
