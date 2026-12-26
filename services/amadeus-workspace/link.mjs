import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

// Only wslink mounts /identity. The worker gets the public binding
// and a local Unix domain socket, never the key or the HTTP session.
const configPath = "/identity/workspace.json";
const pendingPath = "/identity/pending.json";
const bindingPath = "/channel/binding.json";
const socketPath = "/channel/workspace.sock";
const read = filePath => JSON.parse(fs.readFileSync(filePath, "utf8"));

function save(filePath, value) {
  fs.writeFileSync(filePath + ".tmp", JSON.stringify(value), { mode: 0o600 });
  if (filePath === bindingPath) fs.chmodSync(filePath + ".tmp", 0o640);
  fs.renameSync(filePath + ".tmp", filePath);
}

function publish({ id, owner }) {
  save(bindingPath, { id, owner });
}

const SINGLE_LABEL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_SUFFIX_RE = /\.(?:local|lan|home\.arpa|internal|localhost)$/;
const HEX_NUM_RE = /^0x[0-9a-f]+$/;
const IPV4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const IPV4_MAPPED_HEX_RE = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;
const IPV4_MAPPED_DOT_RE = /^::ffff:(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
export const INVITATION_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#\s]+)\/#?(ws_[\w-]{43})$/;

function isPrivateIPv4Octets(a, b, c, d) {
  if ([a, b, c, d].some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  return false;
}

export function isUnspecifiedHost(rawHost) {
  let h = String(rawHost || "").trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!h) return true;
  if (h === "0.0.0.0" || h === "::" || h === "::ffff:0:0" || h === "::ffff:0.0.0.0") return true;
  if (h.includes(":") && net.isIPv6(h)) {
    const bare = h.replace(/:/g, "");
    if (/^0+$/.test(bare)) return true;
  }
  return false;
}

export function isPrivateOrLocalHost(rawHost) {
  let h = String(rawHost || "").trim().toLowerCase();
  if (!h) return false;
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (!h || /[\s/?#@%]/.test(h)) return false;

  if (h === "localhost") return true;

  const v4 = IPV4_RE.exec(h);
  if (v4) {
    return isPrivateIPv4Octets(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]));
  }

  if (h.includes(":")) {
    if (!net.isIPv6(h)) return false;
    if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
    const mappedHex = IPV4_MAPPED_HEX_RE.exec(h);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateIPv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
    }
    const mappedDot = IPV4_MAPPED_DOT_RE.exec(h);
    if (mappedDot) {
      return isPrivateIPv4Octets(
        Number(mappedDot[1]),
        Number(mappedDot[2]),
        Number(mappedDot[3]),
        Number(mappedDot[4])
      );
    }
    const first = h.split(":")[0];
    if (first && /^[0-9a-f]{1,4}$/.test(first)) {
      const n = parseInt(first, 16);
      if (n >= 0xfc00 && n <= 0xfdff) return true; // fc00::/7 ULA
      if (n >= 0xfe80 && n <= 0xfebf) return true; // fe80::/10 link-local
    }
    return false;
  }

  if (LOCAL_SUFFIX_RE.test(h)) {
    const labels = h.split(".");
    return labels.every(lbl => SINGLE_LABEL_HOST_RE.test(lbl));
  }

  if (
    !h.includes(".") &&
    SINGLE_LABEL_HOST_RE.test(h) &&
    !/^\d+$/.test(h) &&
    !HEX_NUM_RE.test(h)
  ) {
    return true;
  }

  return false;
}

export function validateCoreOrigin(rawOrigin) {
  const text = String(rawOrigin || "").trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("неверный адрес core");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("поддерживаются только https:// и локальный http://");
  }
  if (url.username || url.password || url.href !== url.origin + "/" || text.includes("@")) {
    throw new Error("адрес core не должен содержать логин, путь или параметры");
  }
  if (isUnspecifiedHost(url.hostname)) {
    throw new Error("адрес core не может быть 0.0.0.0 или ::");
  }
  if (url.protocol === "https:") {
    return url.origin;
  }
  if (!isPrivateOrLocalHost(url.hostname)) {
    throw new Error("http:// разрешён только для локальной сети");
  }
  return url.origin;
}

export function parseInvitation(rawInput) {
  const input = String(rawInput || "").trim();
  const match = INVITATION_RE.exec(input);
  if (!match) throw new Error("вставьте адрес и токен одной строкой");
  const origin = validateCoreOrigin(match[1]);
  const token = match[2];
  return { origin, token };
}

async function pair() {
  if (fs.existsSync(configPath)) throw new Error("среда уже подключена");
  const input = fs.readFileSync(0, "utf8").trim();
  const { origin, token } = parseInvitation(input);
  const digest = createHash("sha256").update(input).digest("hex");
  const pending = fs.existsSync(pendingPath) && read(pendingPath);
  const key = pending?.digest === digest ? pending.key : randomBytes(32).toString("base64url");
  save(pendingPath, { digest, key });
  const res = await fetch(origin + "/app/workspace/v1/pair", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "content-type": "application/json" }, body: JSON.stringify({ token, key }),
  });
  if (!res.ok) {
    throw new Error(res.status === 403 ? "приглашение недействительно или истекло" : "ошибка подключения " + res.status);
  }
  const { id, owner } = await res.json();
  if (!/^ws[1-9]\d{0,5}$/.test(String(id || "")) || !/^[1-9]\d{0,18}$/.test(String(owner || ""))) {
    throw new Error("неверный ответ core");
  }
  const config = { id, owner: String(owner), origin, key };
  fs.writeFileSync(configPath, JSON.stringify(config), { flag: "wx", mode: 0o600 });
  fs.rmSync(pendingPath, { force: true });
  publish(config);
  console.log("зарегистрирована " + id);
}

async function connect(local) {
  const { origin: rawOrigin, key } = read(configPath);
  const origin = validateCoreOrigin(rawOrigin);
  const abort = new AbortController();
  local.once("close", () => abort.abort());
  const timer = setTimeout(() => abort.abort(), 15000);
  try {
    const res = await fetch(origin + "/app/workspace/v1/connect", {
      method: "POST", redirect: "error", signal: abort.signal,
      headers: { authorization: "Bearer " + key },
    });
    clearTimeout(timer);
    const session = res.headers.get("x-workspace-session");
    if (!res.ok || !/^[\w-]{43}$/.test(session || "")) throw new Error("core " + res.status);
    let seq = 0;
    async function upload() {
      for await (const chunk of local) {
        for (let pos = 0; pos < chunk.length; pos += 1024 * 1024) {
          const response = await fetch(origin + "/app/workspace/v1/data", {
            method: "POST", redirect: "error", body: chunk.subarray(pos, pos + 1024 * 1024),
            headers: { authorization: "Bearer " + session, "x-workspace-sequence": String(seq++) },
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

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

const isBootstrapLink = Boolean(process.argv[1]) &&
  path.basename(process.argv[1]) === "bootstrap.mjs" &&
  process.argv[2] === "link";

if (isDirectRun() && process.argv[2] === "pair") {
  process.umask(0o077);
  try { await pair(); }
  catch (err) {
    console.error(err instanceof TypeError || err instanceof SyntaxError ? "проверьте адрес и доступность core" : err.message);
    process.exitCode = 1;
  }
} else if (isDirectRun() || isBootstrapLink) {
  process.umask(0o077);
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
