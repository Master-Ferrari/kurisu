import net from "node:net";

export const DOMAIN_RE =
  /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;

const SINGLE_LABEL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_SUFFIX_RE = /\.(?:local|lan|home\.arpa|internal|localhost)$/;
const HEX_NUM_RE = /^0x[0-9a-f]+$/;
const IPV4_RE =
  /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const IPV4_MAPPED_HEX_RE = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;
const IPV4_MAPPED_DOT_RE =
  /^::ffff:(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

function isPrivateIPv4Octets(a, b, c, d) {
  if ([a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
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
    return labels.every((lbl) => SINGLE_LABEL_HOST_RE.test(lbl));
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

export function isValidDomain(raw) {
  const d = String(raw || "").trim().toLowerCase();
  if (!d || d.length > 253 || !DOMAIN_RE.test(d)) return false;
  if (LOCAL_SUFFIX_RE.test(d)) return false;
  return true;
}

export function normalizeDomain(raw) {
  const d = String(raw || "").trim().toLowerCase();
  if (!isValidDomain(d)) {
    throw new Error("invalid domain");
  }
  return d;
}

export function normalizeOrigin(raw, { allowLocalHttp = false } = {}) {
  const text = String(raw || "").trim();
  const url = new URL(text);
  if (url.username || url.password || url.href !== url.origin + "/") {
    throw new Error("origin must not contain credentials, path, query, or fragment");
  }
  if (isUnspecifiedHost(url.hostname)) {
    throw new Error("origin must not use an unspecified address");
  }
  if (url.protocol === "https:") {
    return url.origin;
  }
  if (url.protocol === "http:" && allowLocalHttp && isPrivateOrLocalHost(url.hostname)) {
    return url.origin;
  }
  throw new Error(
    allowLocalHttp
      ? "origin must be an HTTPS origin or a local/private HTTP origin"
      : "AMADEUS_PUBLIC_URL must be an HTTPS origin"
  );
}

export function normalizeLanAddress(raw, { defaultPort = null } = {}) {
  const text = String(raw || "").trim();
  if (!text) return "";
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  let candidate = hasScheme ? text : `http://${text}`;
  const parsedInitial = new URL(candidate);
  if (!hasScheme && !parsedInitial.port && Number.isInteger(defaultPort) && defaultPort >= 1 && defaultPort <= 65535) {
    const hostPart = parsedInitial.hostname.includes(":")
      ? `[${parsedInitial.hostname}]`
      : parsedInitial.hostname;
    candidate = `http://${hostPart}:${defaultPort}`;
  }
  const url = new URL(candidate);
  if (url.username || url.password || url.href !== url.origin + "/") {
    throw new Error("LAN address must not contain credentials, path, query, or fragment");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("LAN address must use http:// or https://");
  }
  if (isUnspecifiedHost(url.hostname) || !isPrivateOrLocalHost(url.hostname)) {
    throw new Error("LAN address must be a local or private network host/IP");
  }
  return url.origin;
}

export function isLanEnabled(env = process.env) {
  if (env.AMADEUS_LAN_ENABLED === "1") return true;
  if (env.AMADEUS_LAN_ENABLED === "0") return false;
  return env.AMADEUS_CORE_ONLY === "1";
}

export function isLanNodesEnabled(env = process.env) {
  if (!isLanEnabled(env)) return false;
  if (env.AMADEUS_LAN_NODES === "1") return true;
  if (env.AMADEUS_LAN_NODES === "0") return false;
  return true;
}

export function lanOrigin(env = process.env) {
  const raw = String(env.AMADEUS_LAN_ORIGIN || "").trim();
  if (!raw) return "";
  try {
    return normalizeLanAddress(raw);
  } catch {
    return "";
  }
}

export function publicOrigin(env = process.env) {
  const allowLocalHttp =
    env.AMADEUS_ALLOW_LOCAL_HTTP === "1" || isLanEnabled(env);
  const raw = env.AMADEUS_PUBLIC_URL || "https://amadeus.master-ferrari.com";
  return normalizeOrigin(raw, { allowLocalHttp });
}

export function allowedOrigins(env = process.env) {
  const allowLocalHttp =
    env.AMADEUS_ALLOW_LOCAL_HTTP === "1" || isLanEnabled(env);
  const out = [];
  const seen = new Set();
  const add = (value) => {
    if (!value) return;
    try {
      const norm = normalizeOrigin(value, { allowLocalHttp });
      if (!seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    } catch {}
  };
  add(publicOrigin(env));
  const extra = String(env.AMADEUS_EXTRA_ORIGINS || "");
  for (const part of extra.split(",")) {
    const item = part.trim();
    if (!item) continue;
    add(/^[a-z][a-z0-9+.-]*:\/\//i.test(item) ? item : `https://${item}`);
  }
  if (isLanEnabled(env)) {
    add(lanOrigin(env));
  }
  return out;
}

export function allowedHostnames(env = process.env) {
  const hosts = new Set();
  for (const orig of allowedOrigins(env)) {
    try {
      hosts.add(new URL(orig).hostname.toLowerCase());
    } catch {}
  }
  return hosts;
}
