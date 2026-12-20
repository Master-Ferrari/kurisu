import fs from "node:fs";
import path from "node:path";
import { createHash, createPublicKey, verify } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { WEB_VERSION } from "./public/sdk/version.js";

const official = "https://amadeus-hub.master-ferrari.com";
const officialKey = "MCowBQYDK2VwAyEAWm8HgT+HqfSCMC9y7erIcVupYtljtppI37zRsf4ay4w=";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const validHash = hash => /^[a-f0-9]{64}$/.test(hash);
const fail = message => { throw Object.assign(Error(message), { status: 400 }); };

export function checkIndex({ manifest, signature }, key, floor = 0) {
  const pub = createPublicKey({ key: Buffer.from(key, "base64"), type: "spki", format: "der" });
  if (pub.asymmetricKeyType !== "ed25519" ||
      !verify(null, Buffer.from(JSON.stringify(manifest)), pub, Buffer.from(signature, "base64")))
    fail("invalid hub signature");
  if (manifest.schema !== 1 || !Number.isSafeInteger(manifest.sequence) || manifest.sequence < floor ||
      !Number.isSafeInteger(manifest.web.version) || manifest.web.minCoreProtocol !== 1)
    fail("unsupported or stale hub release");
  return manifest;
}

export function createHub(dir, transport = fetch) {
  let config = {
    url: process.env.AMADEUS_HUB_URL || official,
    enabled: !!process.env.AMADEUS_HUB_URL, web: true, native: true, catalog: true,
  };
  const key = process.env.AMADEUS_HUB_KEY || officialKey;
  let index, controller, error = "", timer, active;
  const file = name => path.join(dir, name);
  function atomic(name, data) {
    fs.writeFileSync(file(name + ".tmp"), data, { mode: 0o600 });
    fs.renameSync(file(name + ".tmp"), file(name));
  }
  if (dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(file("config"))) config = JSON.parse(fs.readFileSync(file("config")));
    if (key && fs.existsSync(file("index"))) {
      try { index = checkIndex(JSON.parse(fs.readFileSync(file("index"))), key); }
      catch (e) { error = e.message; }
    }
  }
  const enabled = () => Boolean(dir && key && config.enabled);
  async function get(name, limit, signal) {
    // Only the operator can configure an internal mirror. Signatures remain mandatory.
    const origin = config.url === official && process.env.AMADEUS_HUB_MIRROR || config.url;
    const response = await transport(origin + "/v1/" + name, {
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
    });
    if (!response.ok) fail("hub HTTP " + response.status);
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > limit) fail("hub response too large");
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks);
  }
  const pending = new Map();
  async function blob(spec, signal) {
    const { sha256, size } = spec;
    if (!validHash(sha256) || !Number.isSafeInteger(size) || size < 1 || size > 256 * 1024 ** 2)
      fail("invalid hub artifact");
    const dest = file(sha256);
    if (fs.existsSync(dest) && sha(fs.readFileSync(dest)) === sha256) return dest;
    if (!pending.has(dest)) pending.set(dest, get(sha256, size, signal).then(bytes => {
      signal.throwIfAborted();
      if (bytes.length !== size || sha(bytes) !== sha256) fail("invalid hub checksum");
      atomic(sha256, bytes);
      return dest;
    }).finally(() => pending.delete(dest)));
    return pending.get(dest);
  }
  async function sync(signal) {
    const raw = await get("index.json", 1024 * 1024, signal);
    const next = checkIndex(JSON.parse(raw), key, index?.sequence);
    const web = next.web;
    if (config.web && web.version > WEB_VERSION && web.version >= (index?.web.version || 0)) {
      const dest = file("web-" + web.sha256);
      if (!validHash(web.sha256)) fail("invalid web digest");
      if (!fs.existsSync(dest)) {
        const src = await blob(web, signal);
        const files = JSON.parse(gunzipSync(fs.readFileSync(src), { maxOutputLength: 64 * 1024 ** 2 }));
        if (!files["index.html"] || !files["app.js"] ||
            !Buffer.from(files["sdk/version.js"], "base64").toString().includes("WEB_VERSION = " + web.version + ";"))
          fail("inconsistent web release");
        const tmp = fs.mkdtempSync(file("staging-"));
        try {
          for (const [name, data] of Object.entries(files)) {
            if (!name.split("/").every(part => /^[a-zA-Z0-9_][\w.-]*$/.test(part))) fail("invalid web path");
            const out = path.join(tmp, name);
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.writeFileSync(out, Buffer.from(data, "base64"));
          }
          fs.renameSync(tmp, dest);
        } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
      }
    }
    signal.throwIfAborted();
    if (index && next.web.version < index.web.version) fail("web rollback");
    atomic("index", raw);
    index = next;
    error = "";
  }
  function refresh() {
    if (!enabled() || active) return;
    controller ??= new AbortController();
    const signal = controller.signal;
    active = sync(signal).catch(e => { if (!signal.aborted) error = e.message; })
      .finally(() => { if (!signal.aborted) active = null; });
    return active;
  }
  function stop() {
    clearInterval(timer);
    controller?.abort();
    controller = active = null;
  }
  function start() {
    if (!enabled()) return;
    refresh();
    timer = setInterval(refresh, 15 * 60_000);
    timer.unref();
  }
  function configure(input) {
    if (!dir) fail("hub storage unavailable");
    const url = URL.parse(input.url);
    if (!url || url.protocol !== "https:" || url.href !== url.origin + "/") fail("expected HTTPS origin");
    if (input.enabled && !key) fail("missing AMADEUS_HUB_KEY");
    const next = { url: url.origin };
    for (const k of ["enabled", "web", "native", "catalog"]) {
      if (typeof input[k] !== "boolean") fail("invalid hub settings");
      next[k] = input[k];
    }
    atomic("config", JSON.stringify(next));
    stop();
    config = next;
    start();
  }
  function webRoot() {
    if (!enabled() || !config.web || !index || index.web.version <= WEB_VERSION) return null;
    const dest = file("web-" + index.web.sha256);
    return fs.existsSync(dest) ? dest : null;
  }
  function catalog() {
    return enabled() && config.catalog ? index?.packages || [] : [];
  }
  async function artifact(name) {
    if (!enabled() || !index) return null;
    const spec = validHash(name) ? catalog().find(p => p.sha256 === name) :
      config.native && Object.hasOwn(index.native, name) && index.native[name];
    return spec ? blob(spec, controller.signal) : null;
  }
  return { start, stop, configure, webRoot, artifact, catalog, refresh,
    release: () => enabled() && index ? { web: config.web ? index.web.version : null,
      desktop: config.native ? index.desktop : null, changelog: index.changelog } : null,
    status: () => ({ ...config, ready: Boolean(dir && key), error, sequence: index?.sequence }),
    desktop: () => enabled() && config.native && index?.desktop || null };
}

export const hub = createHub(process.env.AMADEUS_HUB_DIR);
