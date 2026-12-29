import http from 'node:http';
import net from 'node:net';
import { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { consoleAccess } from './console-access.mjs';
import { createEnrollment } from './enrollment.mjs';
import { deviceSessions } from './device-sessions.mjs';
import { readFileSync } from 'node:fs';

const digest = value => createHash('sha256').update(value).digest();
const fail = (status, message) => { throw Object.assign(new Error(message), {status}); };
const uid = value => {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value)) fail(400, 'Invalid Telegram user');
  return value;
};
const MCP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_MCP_NAMES = new Set(['amadeus', 'pc']);
function sanitizeMcps(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail(400, 'Invalid MCP list');
  if (raw.length > 32) fail(400, 'Too many MCP servers');
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') fail(400, 'Invalid MCP entry');
    const name = String(item.name || '').trim().toLowerCase();
    const transport = String(item.transport || 'stdio').trim().toLowerCase();
    if (!MCP_NAME_RE.test(name) || RESERVED_MCP_NAMES.has(name)) fail(400, 'Invalid MCP name');
    if (transport !== 'stdio' && transport !== 'http') fail(400, 'Invalid MCP transport');
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ name, transport });
  }
  return out;
}
const SHARE_ID_RE = /^(?:folder1|s_[a-f0-9]{8,24})$/;
const MAX_SHARES_PER_DEVICE = 16;
function sanitizeShares(raw, multiShare, { allowEmpty = false } = {}) {
  if (!Array.isArray(raw)) fail(400, 'Invalid workspace');
  if (!multiShare) {
    if (raw.length !== 1) fail(400, 'Open the current Amadeus client');
    const { id, name, write } = raw[0] || {};
    if (id !== 'folder1' || write !== true || typeof name !== 'string' || !name || name.length > 255 ||
      /[\\/\p{Cc}\p{Cf}]/u.test(name)) fail(400, 'Invalid workspace');
    return [{ id, name, write: true }];
  }
  if (!allowEmpty && raw.length === 0) fail(400, 'Invalid workspace');
  if (raw.length > MAX_SHARES_PER_DEVICE) fail(400, 'Too many shared folders');
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') fail(400, 'Invalid workspace');
    const id = String(item.id || '').trim();
    const name = String(item.name || '').trim();
    const localPath = typeof item.localPath === 'string' ? item.localPath.trim() : '';
    if (!SHARE_ID_RE.test(id) || item.write !== true || !name || name.length > 255 ||
      /[\\/\p{Cc}\p{Cf}]/u.test(name)) fail(400, 'Invalid workspace');
    if (localPath && (localPath.length > 400 || /[\p{Cc}\p{Cf}]/u.test(localPath))) fail(400, 'Invalid workspace path');
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name, ...(localPath ? { localPath } : {}), write: true });
  }
  return out;
}
async function body(req, { requireJson = true } = {}) {
  const ct = String(req?.headers?.['content-type'] || '').trim();
  if (requireJson && ct && !/^application\/json\b/i.test(ct)) {
    fail(415, 'Expected application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 200000) fail(413, 'Request too large');
    chunks.push(chunk);
  }
  if (size > 0 && requireJson && !/^application\/json\b/i.test(ct)) {
    fail(415, 'Expected application/json');
  }
  try { return JSON.parse(Buffer.concat(chunks).toString() || '{}'); }
  catch { fail(400, 'Invalid JSON'); }
}
function endpoint(handler) {
  return http.createServer({requestTimeout: 15000, headersTimeout: 10000}, async (req,res) => {
    try {
      if (req.method !== 'POST') fail(405, 'Use POST');
      const result = await handler(req.url, req.headers.authorization || '', await body(req));
      res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(error.status || 500, {'Content-Type':'application/json','Cache-Control':'no-store'})
        .end(JSON.stringify({error:error.status ? error.message : 'Relay error'}));
    }
  });
}

function parseCookies(header) {
  const out = {};
  const raw = Array.isArray(header) ? header.join('; ') : header;
  if (typeof raw !== 'string') return out;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

function getCookieValues(header, name) {
  const values = [];
  const raw = Array.isArray(header) ? header.join('; ') : header;
  if (typeof raw !== 'string' || !raw) return values;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === name) {
      const val = part.slice(idx + 1).trim();
      if (val) values.push(val);
    }
  }
  return values;
}

export function isCanonicalRequestUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.startsWith('/')) return false;
  if (/[\x00-\x1f\x7f]/.test(rawUrl)) return false;
  const qIdx = rawUrl.indexOf('?');
  const urlPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  if (!urlPath.startsWith('/')) return false;
  if (urlPath.includes('\\') || urlPath.includes('#')) return false;
  if (/%(?:2e|2f|5c|00)/i.test(urlPath)) return false;
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(urlPath)) return false;
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return false;
  }
  if (!decoded.startsWith('/') || decoded.includes('\\') || /[\x00-\x1f\x7f]/.test(decoded)) return false;
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(decoded)) return false;
  try {
    const parsed = new URL(urlPath, 'http://127.0.0.1');
    if (parsed.pathname !== urlPath) return false;
  } catch {
    return false;
  }
  return true;
}

const SINGLE_LABEL_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_SUFFIX_RE = /\.(?:local|lan|home\.arpa|internal|localhost)$/;
const IPV4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const IPV4_MAPPED_HEX_RE = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/;
const IPV4_MAPPED_DOT_RE = /^::ffff:(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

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
  let h = String(rawHost || '').trim().toLowerCase();
  if (!h) return false;
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h === '0.0.0.0' || h === '::' || h === '::ffff:0:0' || h === '::ffff:0.0.0.0') return true;
  if (net.isIPv6(h)) {
    const mappedHex = IPV4_MAPPED_HEX_RE.exec(h);
    if (mappedHex) {
      return parseInt(mappedHex[1], 16) === 0 && parseInt(mappedHex[2], 16) === 0;
    }
    const mappedDot = IPV4_MAPPED_DOT_RE.exec(h);
    if (mappedDot) {
      return Number(mappedDot[1]) === 0 && Number(mappedDot[2]) === 0 && Number(mappedDot[3]) === 0 && Number(mappedDot[4]) === 0;
    }
    if (/^[0:]+$/.test(h)) return true;
  }
  return false;
}

export function isPrivateOrLocalHost(rawHost) {
  let h = String(rawHost || '').trim().toLowerCase();
  if (!h) return false;
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (!h || /[\s/?#@%]/.test(h)) return false;
  if (isUnspecifiedHost(h)) return false;

  if (h === 'localhost') return true;

  const v4 = IPV4_RE.exec(h);
  if (v4) {
    return isPrivateIPv4Octets(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]));
  }

  if (h.includes(':')) {
    if (!net.isIPv6(h)) return false;
    if (h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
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
    const first = h.split(':')[0];
    if (first && /^[0-9a-f]{1,4}$/.test(first)) {
      const n = parseInt(first, 16);
      if (n >= 0xfc00 && n <= 0xfdff) return true; // fc00::/7 ULA
      if (n >= 0xfe80 && n <= 0xfebf) return true; // fe80::/10 link-local
    }
    return false;
  }

  if (LOCAL_SUFFIX_RE.test(h)) {
    const labels = h.split('.');
    return labels.every((lbl) => SINGLE_LABEL_HOST_RE.test(lbl));
  }

  if (!h.includes('.') && SINGLE_LABEL_HOST_RE.test(h) && !/^\d+$/.test(h) && !/^0x[0-9a-f]+$/.test(h)) {
    return true;
  }

  return false;
}

export function isLoopbackRemote(req) {
  const addr = String(req?.socket?.remoteAddress || '').trim().toLowerCase();
  if (!addr) return false;
  if (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1') return true;
  if (addr.startsWith('127.')) {
    const m = IPV4_RE.exec(addr);
    if (m && [m[1], m[2], m[3], m[4]].every((x) => Number(x) <= 255)) return true;
  }
  if (addr.startsWith('::ffff:127.')) {
    const m = IPV4_MAPPED_DOT_RE.exec(addr);
    if (m && [m[1], m[2], m[3], m[4]].every((x) => Number(x) <= 255)) return true;
  }
  return false;
}

function normalizeRemoteIp(rawAddr) {
  let addr = String(rawAddr || '').trim().toLowerCase();
  if (!addr) return '';
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
  if (addr.startsWith('::ffff:')) {
    const rest = addr.slice('::ffff:'.length);
    if (IPV4_RE.test(rest)) return rest;
  }
  return addr;
}

export function isTrustedProxyRequest(req, env = process.env) {
  if (env.AMADEUS_CORE_ONLY !== '1') return true;
  if (req?.socket?.encrypted) return true;
  const proxyMode = String(env.AMADEUS_PROXY_MODE || '').trim().toLowerCase();
  const proxyToken = String(env.AMADEUS_PROXY_TOKEN || '');
  const rawProvided = req?.headers?.['x-amadeus-proxy-token'];
  if (proxyToken) {
    if (typeof rawProvided === 'string' && rawProvided.length > 0) {
      return timingSafeEqual(digest(rawProvided), digest(proxyToken));
    }
    if (Array.isArray(rawProvided)) return false;
    // Managed Caddy always injects X-Amadeus-Proxy-Token; reject unauthenticated non-loopback proxy claims
    if (proxyMode === 'caddy' && !isLoopbackRemote(req)) {
      return false;
    }
  }
  if (isLoopbackRemote(req)) return true;
  const remote = normalizeRemoteIp(req?.socket?.remoteAddress);
  const trustedRaw = String(env.AMADEUS_TRUSTED_PROXIES || '').trim();
  if (trustedRaw) {
    if (remote) {
      for (const part of trustedRaw.split(',')) {
        const ip = normalizeRemoteIp(part);
        if (ip && ip === remote) return true;
      }
    }
    return false;
  }
  // In external reverse proxy mode with LAN disabled (host port bound strictly to 127.0.0.1),
  // Docker/Podman forwards host-loopback reverse proxy traffic via the container bridge gateway.
  if (proxyMode === 'external' && env.AMADEUS_LAN_ENABLED === '0' && remote && isPrivateOrLocalHost(remote)) {
    return true;
  }
  return false;
}

export function resolveClientIp(req, env = process.env) {
  if (isTrustedProxyRequest(req, env)) {
    const cfIp = normalizeRemoteIp(req?.headers?.['cf-connecting-ip']);
    if (cfIp && (net.isIP(cfIp) !== 0)) return cfIp;
    const xffRaw = req?.headers?.['x-forwarded-for'];
    const xffStr = Array.isArray(xffRaw) ? xffRaw[0] : String(xffRaw || '');
    if (xffStr) {
      const first = normalizeRemoteIp(xffStr.split(',')[0]);
      if (first && (net.isIP(first) !== 0)) return first;
    }
    const realIp = normalizeRemoteIp(req?.headers?.['x-real-ip']);
    if (realIp && (net.isIP(realIp) !== 0)) return realIp;
  }
  return normalizeRemoteIp(req?.socket?.remoteAddress) || 'unknown';
}

export function isCoreLanEnabled(env = process.env) {
  return env.AMADEUS_CORE_ONLY === '1' && env.AMADEUS_LAN_ENABLED !== '0';
}

export function isHttpsRequest(req, env = process.env) {
  if (req?.socket?.encrypted) return true;
  if (!isTrustedProxyRequest(req, env)) return false;
  const xfpRaw = req?.headers?.['x-forwarded-proto'];
  const xfpStr = Array.isArray(xfpRaw) ? xfpRaw.join(',') : String(xfpRaw || '');
  const xfpParts = xfpStr.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (xfpParts.length > 0 && xfpParts.at(-1) === 'https') return true;
  const cfvRaw = req?.headers?.['cf-visitor'];
  if (typeof cfvRaw === 'string' && cfvRaw.trim()) {
    try {
      const parsed = JSON.parse(cfvRaw);
      if (parsed && typeof parsed === 'object' && String(parsed.scheme || '').toLowerCase() === 'https') {
        return true;
      }
    } catch {}
  }
  return false;
}

export function cookieSecureAttr(req, env = process.env) {
  if (isCoreLanEnabled(env) && req && !isHttpsRequest(req, env)) {
    const rawHost = req?.headers?.host;
    if (rawHost !== undefined) {
      const host = extractRequestHost(rawHost);
      if (host && isPrivateOrLocalHost(host)) return '';
    } else {
      const remote = normalizeRemoteIp(req?.socket?.remoteAddress);
      if (remote && isPrivateOrLocalHost(remote)) return '';
    }
  }
  return '; Secure';
}

function extractRequestHost(rawHostHeader) {
  const raw = String(rawHostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end <= 1) return '';
    const rest = raw.slice(end + 1);
    if (rest && !/^:\d+$/.test(rest)) return '';
    return raw.slice(1, end);
  }
  const colon = raw.indexOf(':');
  if (colon >= 0) {
    const rest = raw.slice(colon + 1);
    if (!/^\d+$/.test(rest)) return '';
    return raw.slice(0, colon);
  }
  return raw;
}

function normalizeHostPort(rawHostHeader, isHttps) {
  const raw = String(rawHostHeader || '').trim().toLowerCase();
  if (!raw) return '';
  const host = extractRequestHost(raw);
  if (!host) return '';
  let port = '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    const rest = raw.slice(end + 1);
    if (rest.startsWith(':')) port = rest.slice(1);
  } else {
    const colon = raw.indexOf(':');
    if (colon >= 0) port = raw.slice(colon + 1);
  }
  if ((isHttps && port === '443') || (!isHttps && port === '80')) port = '';
  const formattedHost = host.includes(':') ? `[${host}]` : host;
  return port ? `${formattedHost}:${port}` : formattedHost;
}

export function enforceBrowserCsrf(req, env = process.env) {
  const method = String(req?.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;

  const ct = String(req?.headers?.['content-type'] || '').trim().toLowerCase();
  if (ct.startsWith('application/x-www-form-urlencoded') || ct.startsWith('multipart/form-data')) {
    fail(415, 'Формат формы не поддерживается');
  }

  const sfs = String(req?.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') {
    fail(403, 'Межсайтовый запрос отклонён');
  }

  const originHeader = req?.headers?.origin;
  if (originHeader !== undefined) {
    const origRaw = Array.isArray(originHeader) ? originHeader[0] : String(originHeader).trim();
    if (!origRaw || origRaw.toLowerCase() === 'null') {
      fail(403, 'Межсайтовый запрос отклонён');
    }
    let origUrl;
    try {
      origUrl = new URL(origRaw);
    } catch {
      fail(403, 'Некорректный заголовок Origin');
    }
    if (origUrl.protocol !== 'https:' && origUrl.protocol !== 'http:') {
      fail(403, 'Некорректный протокол Origin');
    }
    const reqHttps = isHttpsRequest(req, env);
    if (reqHttps && origUrl.protocol !== 'https:') {
      fail(403, 'Межсайтовый запрос отклонён');
    }
    const expectedHostPort = normalizeHostPort(req?.headers?.host, origUrl.protocol === 'https:');
    const gotHostPort = normalizeHostPort(origUrl.host, origUrl.protocol === 'https:');
    if (!expectedHostPort || expectedHostPort !== gotHostPort) {
      fail(403, 'Межсайтовый запрос отклонён');
    }
  }
}

function parseHostEntry(raw, { allowLocalHttp = false, defaultScheme = 'https', requirePrivate = false } = {}) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  const candidate = hasScheme ? text : `${defaultScheme}://${text}`;
  try {
    const u = new URL(candidate);
    if (u.username || u.password || u.href !== u.origin + '/') return '';
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    let hostname = u.hostname.toLowerCase();
    if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
    if (!hostname || isUnspecifiedHost(hostname)) return '';
    if (requirePrivate && !isPrivateOrLocalHost(hostname)) return '';
    if (u.protocol === 'http:' && !(allowLocalHttp && isPrivateOrLocalHost(hostname))) {
      return '';
    }
    return hostname;
  } catch {
    return '';
  }
}

function parsePublicOrigin(env = process.env) {
  const raw = String(env.AMADEUS_PUBLIC_URL || '').trim();
  if (raw) {
    try {
      const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
      const u = new URL(candidate);
      let hostname = u.hostname.toLowerCase();
      if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
      if ((u.protocol === 'https:' || u.protocol === 'http:') && hostname && !isUnspecifiedHost(hostname)) return u;
    } catch {}
  }
  return new URL('https://amadeus.master-ferrari.com');
}

export function getAllowedPublicHosts(env = process.env) {
  const lanEnabled = isCoreLanEnabled(env);
  const hosts = new Set();
  const addEntry = (raw, opts) => {
    const h = parseHostEntry(raw, opts);
    if (h) hosts.add(h);
  };

  const primaryRaw = String(env.AMADEUS_PUBLIC_URL || '').trim() || 'https://amadeus.master-ferrari.com';
  addEntry(primaryRaw, { allowLocalHttp: lanEnabled, defaultScheme: 'https' });

  const extraRaw = String(env.AMADEUS_EXTRA_ORIGINS || '');
  for (const part of extraRaw.split(',')) {
    const item = part.trim();
    if (!item) continue;
    addEntry(item, { allowLocalHttp: lanEnabled, defaultScheme: 'https' });
  }

  if (lanEnabled) {
    const lanRaw = String(env.AMADEUS_LAN_ORIGIN || '').trim();
    if (lanRaw) {
      addEntry(lanRaw, { allowLocalHttp: true, defaultScheme: 'http', requirePrivate: true });
    }
  }

  return hosts;
}

export function isAllowedPublicHost(host, env = process.env) {
  let h = String(host || '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (!h) return false;
  if (getAllowedPublicHosts(env).has(h)) return true;
  if (isCoreLanEnabled(env) && isPrivateOrLocalHost(h)) return true;
  return false;
}

function getAdminHosts(env = process.env) {
  const raw = String(env.AMADEUS_ADMIN_HOST || '').trim();
  if (!raw) return null;
  const hosts = new Set();
  for (const part of raw.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const h = parseHostEntry(item, { allowLocalHttp: true, defaultScheme: 'https' });
    if (h) hosts.add(h);
  }
  return hosts;
}

function isAdminRequestHost(host, env = process.env) {
  if (!host) return false;
  const adminHosts = getAdminHosts(env);
  if (adminHosts) return adminHosts.has(host);
  return !env.AMADEUS_PUBLIC_URL && host.startsWith('kurisu-admin.');
}

export function createRelay({adminKey, dataDir, clock = Date.now, rules, allowedUsers, chatApiKey = '', chatApiPort = 24785, chatApiRetryAttempts = 16, chatApiRetryDelayMs = 350}) {
  if (typeof adminKey !== 'string' || adminKey.length < 32) throw new Error('A private control key of at least 32 characters is required');
  const sessions=deviceSessions(dataDir,clock,allowedUsers),{devices}=sessions;
  const enrollment=createEnrollment({adminKey,dataDir,clock,allowedUsers,sessions});
  const minIssuedByUser = new Map();
  const revokedSids = new Set();
  const revokedSlots = new Set();

  const consoleAuth = consoleAccess(clock);
  const fileAuth = consoleAccess(clock);
  function claimConsoleGrant(auth, data) {
    const d = devices.get(data.device);
    if (!d?.binding || !(d.fullWorkspace || d.consoleOnly) || !timingSafeEqual(d.hash, digest(auth))) {
      fail(403, 'Device disconnected');
    }
    if (allowedUsers && !allowedUsers.has(d.owner)) {
      sessions.remove(d);
      fail(403, 'Device disconnected');
    }
    if (!d.mounted || !d.tunnel || d.tunnel.destroyed || !consoleAuth.consume(data.permit, d.owner, d.id, data.target)) {
      fail(403, 'console grant rejected');
    }
    return { ok: true };
  }

  const signInvite = (owner, topic) =>
    createHmac('sha256', adminKey).update(`kurisu-invite-v1/${owner}/${topic}`).digest('base64url');
  const signAppCookieV1 = (owner, expSec) =>
    createHmac('sha256', adminKey).update(`amadeus-app-v1/${owner}/${expSec}`).digest('base64url');
  const signPageCookieV1 = (owner, expSec) =>
    createHmac('sha256', adminKey).update(`amadeus-page-v1/${owner}/${expSec}`).digest('base64url');

  const signCookieV2 = (domain, owner, sid, iatSec, expSec) =>
    createHmac('sha256', adminKey).update(`${domain}/${owner}/${sid}/${iatSec}/${expSec}`).digest('base64url');

  function isSessionAllowedInCache(owner, sid, iatMs) {
    if (allowedUsers && !allowedUsers.has(owner)) return false;
    if (sid && sid !== '0' && revokedSids.has(sid)) return false;
    const minTs = minIssuedByUser.get(owner) || 0;
    if (minTs > 0) {
      if (!sid || sid === '0') return false;
      if (iatMs > 0 && iatMs + 1000 < minTs) return false;
    }
    return true;
  }

  function verifyInviteInfo(invite) {
    if (typeof invite !== 'string') return null;
    const m = invite.match(/^([1-9][0-9]{0,18})\.(0|[1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/);
    if (!m) return null;
    const [, owner, slotStr, sig] = m;
    if (allowedUsers && !allowedUsers.has(owner)) return null;
    const slotNum = Number(slotStr);
    if (slotNum === 0 && (minIssuedByUser.get(owner) || 0) > 0) return null;
    if (slotNum > 0 && revokedSlots.has(slotNum)) return null;
    const expected = signInvite(owner, slotStr);
    if (!timingSafeEqual(digest(sig), digest(expected))) return null;
    return { owner, slotNum, slotStr };
  }

  function makeAppCookieHeader(owner, req = null, { sessionId = '0', maxAgeSec = 30 * 24 * 3600 } = {}) {
    const sid = /^s_[a-f0-9]{32}$/.test(String(sessionId || '')) ? String(sessionId) : '0';
    const iatSec = Math.floor(clock() / 1000);
    const expSec = iatSec + maxAgeSec;
    const sig = signCookieV2('amadeus-app-v2', owner, sid, iatSec, expSec);
    return `amadeus_app=${owner}.${sid}.${iatSec}.${expSec}.${sig}; Path=/app; HttpOnly${cookieSecureAttr(req)}; SameSite=Strict; Max-Age=${maxAgeSec}`;
  }

  function makeAdminCookieHeader(owner, req = null, { sessionId = '0', maxAgeSec = 7 * 24 * 3600 } = {}) {
    const sid = /^s_[a-f0-9]{32}$/.test(String(sessionId || '')) ? String(sessionId) : '0';
    const iatSec = Math.floor(clock() / 1000);
    const expSec = iatSec + maxAgeSec;
    const sig = signCookieV2('amadeus-admin-v2', owner, sid, iatSec, expSec);
    return `amadeus_admin=${owner}.${sid}.${iatSec}.${expSec}.${sig}; Path=/; HttpOnly${cookieSecureAttr(req)}; SameSite=Strict; Max-Age=${maxAgeSec}`;
  }

  function makePageCookieHeader(owner, req = null, { sessionId = '0', maxAgeSec = 30 * 24 * 3600 } = {}) {
    const sid = /^s_[a-f0-9]{32}$/.test(String(sessionId || '')) ? String(sessionId) : '0';
    const iatSec = Math.floor(clock() / 1000);
    const expSec = iatSec + maxAgeSec;
    const sig = signCookieV2('amadeus-page-v2', owner, sid, iatSec, expSec);
    return `amadeus_page=${owner}.${sid}.${iatSec}.${expSec}.${sig}; Path=/; HttpOnly${cookieSecureAttr(req)}; SameSite=Lax; Max-Age=${maxAgeSec}`;
  }

  function clearPageCookieHeader(req = null) {
    return `amadeus_page=; Path=/; HttpOnly${cookieSecureAttr(req)}; SameSite=Lax; Max-Age=0`;
  }

  function parseSignedCookie(raw, v2Domain, v1Signer = null) {
    if (typeof raw !== 'string' || !raw) return null;
    const v2 = /^([1-9][0-9]{0,18})\.(0|s_[a-f0-9]{32})\.(\d{9,15})\.(\d{9,15})\.([A-Za-z0-9_-]{43})$/.exec(raw);
    if (v2) {
      const [, owner, sid, iatStr, expStr, sig] = v2;
      if (Number(expStr) * 1000 <= clock()) return null;
      const expected = signCookieV2(v2Domain, owner, sid, iatStr, expStr);
      if (!timingSafeEqual(digest(sig), digest(expected))) return null;
      const iatMs = Number(iatStr) * 1000;
      if (!isSessionAllowedInCache(owner, sid, iatMs)) return null;
      return { owner, sid, iatMs };
    }
    if (v1Signer) {
      const v1 = /^([1-9][0-9]{0,18})\.(\d{9,15})\.([A-Za-z0-9_-]{43})$/.exec(raw);
      if (!v1) return null;
      const [, owner, expStr, sig] = v1;
      if (Number(expStr) * 1000 <= clock()) return null;
      const expected = v1Signer(owner, expStr);
      if (!timingSafeEqual(digest(sig), digest(expected))) return null;
      if (!isSessionAllowedInCache(owner, '0', 0)) return null;
      return { owner, sid: '0', iatMs: 0 };
    }
    return null;
  }

  const COOKIE_SPECS = {
    amadeus_app: { domain: 'amadeus-app-v2', v1: signAppCookieV1, scope: 'app' },
    amadeus_admin: { domain: 'amadeus-admin-v2', v1: signAppCookieV1, scope: 'admin' },
    amadeus_page: { domain: 'amadeus-page-v2', v1: signPageCookieV1, scope: 'page' },
    amadeus_controller: { domain: 'amadeus-controller-v2', v1: null, scope: 'controller' },
  };

  function verifyNamedCookieFirst(cookieHeader, name) {
    const spec = COOKIE_SPECS[name];
    if (!spec) return null;
    for (const rawVal of getCookieValues(cookieHeader, name)) {
      const info = parseSignedCookie(rawVal, spec.domain, spec.v1);
      if (info) return { ...info, scope: spec.scope };
    }
    return null;
  }

  function verifyNamedCookieAll(cookieHeader, name) {
    const spec = COOKIE_SPECS[name];
    if (!spec) return [];
    const out = [];
    for (const rawVal of getCookieValues(cookieHeader, name)) {
      const info = parseSignedCookie(rawVal, spec.domain, spec.v1);
      if (info) out.push({ ...info, scope: spec.scope });
    }
    return out;
  }

  function verifyAppCookieInfo(req) {
    return verifyNamedCookieFirst(req?.headers?.cookie, 'amadeus_app');
  }

  function verifyAdminCookieInfo(req) {
    const adminInfo = verifyNamedCookieFirst(req?.headers?.cookie, 'amadeus_admin');
    if (adminInfo) return adminInfo;
    // Seamless access to /app/admin/* for admins already signed into /app/ (SameSite=Strict)
    return verifyNamedCookieFirst(req?.headers?.cookie, 'amadeus_app');
  }

  function verifyPageCookieInfo(req) {
    return verifyNamedCookieFirst(req?.headers?.cookie, 'amadeus_page');
  }

  function verifyControllerCookieInfo(req) {
    return verifyNamedCookieFirst(req?.headers?.cookie, 'amadeus_controller');
  }

  function verifyAppCookie(req) {
    return verifyAppCookieInfo(req)?.owner || null;
  }

  function verifyPageCookie(req) {
    return verifyPageCookieInfo(req)?.owner || null;
  }

  const MAX_PROXY_RETRY_BODY = 2 * 1024 * 1024;
  const RETRYABLE_UPSTREAM_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ECONNABORTED']);

  function isRetryableUpstreamError(err, method, targetPath) {
    const code = err?.code || '';
    if (code === 'ECONNREFUSED') return true;
    if (!RETRYABLE_UPSTREAM_CODES.has(code)) return false;
    const m = String(method || 'GET').toUpperCase();
    return m === 'GET' || m === 'HEAD' || String(targetPath || '').startsWith('/app/api/sessions/send');
  }

  async function callChatApiJson(method, apiPath, payload = null, owner = null, extraHeaders = {}) {
    if (!chatApiKey) fail(503, 'Chat API not configured');
    const bodyStr = payload !== null ? JSON.stringify(payload) : '';
    const maxAttempts = Math.max(1, Number(chatApiRetryAttempts) || 1);
    const retryDelay = Math.max(0, Number(chatApiRetryDelayMs) || 0);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await new Promise((resolve, reject) => {
          const headers = { 'x-amadeus-internal-key': chatApiKey, ...extraHeaders };
          if (owner) headers['x-amadeus-owner'] = owner;
          if (payload !== null) {
            headers['content-type'] = 'application/json';
            headers['content-length'] = Buffer.byteLength(bodyStr);
          }
          const reqUp = http.request(
            { hostname: '127.0.0.1', port: chatApiPort, path: apiPath, method, headers, timeout: 15000 },
            (upRes) => {
              const chunks = [];
              upRes.on('data', (c) => chunks.push(c));
              upRes.on('end', () => {
                let parsed = {};
                try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch {}
                resolve({ status: upRes.statusCode || 502, data: parsed });
              });
            }
          );
          reqUp.on('error', (err) => reject(Object.assign(new Error('Chat API unavailable'), { status: 502, code: err?.code })));
          reqUp.on('timeout', () => { reqUp.destroy(); reject(Object.assign(new Error('Chat API timeout'), { status: 504, code: 'ETIMEDOUT' })); });
          if (payload !== null) reqUp.write(bodyStr);
          reqUp.end();
        });
      } catch (err) {
        if (attempt < maxAttempts - 1 && isRetryableUpstreamError(err, method, apiPath)) {
          await new Promise((r) => setTimeout(r, retryDelay));
          continue;
        }
        throw err;
      }
    }
  }

  function disconnectDisallowedDevices() {
    if (!allowedUsers) return;
    for (const d of [...devices.values()]) {
      if (!allowedUsers.has(d.owner)) {
        sessions.remove(d);
      }
    }
  }

  async function syncAllowedUsersFromChatApi() {
    if (!chatApiKey || !allowedUsers) return;
    try {
      const r = await callChatApiJson('GET', '/internal/allowed-users');
      if (r.status === 200 && Array.isArray(r.data?.users) && (r.data.users.length > 0 || r.data.authoritative === true)) {
        allowedUsers.clear();
        for (const u of r.data.users) {
          if (typeof u === 'string' && /^[1-9][0-9]{0,18}$/.test(u)) allowedUsers.add(u);
        }
        disconnectDisallowedDevices();
      }
      if (r.status === 200 && r.data?.revocations && typeof r.data.revocations === 'object') {
        const rev = r.data.revocations;
        if (rev.minIssued && typeof rev.minIssued === 'object') {
          minIssuedByUser.clear();
          for (const [u, ts] of Object.entries(rev.minIssued)) {
            const num = Number(ts);
            if (Number.isFinite(num) && num > 0) minIssuedByUser.set(u, num);
          }
        }
        if (Array.isArray(rev.revokedSids)) {
          revokedSids.clear();
          for (const sid of rev.revokedSids) {
            if (typeof sid === 'string' && sid) revokedSids.add(sid);
          }
        }
        if (Array.isArray(rev.revokedSlots)) {
          revokedSlots.clear();
          for (const slot of rev.revokedSlots) {
            const n = Number(slot);
            if (Number.isInteger(n) && n > 0) revokedSlots.add(n);
          }
        }
      }
    } catch {}
  }

  function resolveAppAuth(req) {
    const fromCookie = verifyAppCookieInfo(req);
    if (fromCookie) return fromCookie;
    const devId = req.headers['x-amadeus-device'];
    const auth = req.headers.authorization || '';
    if (typeof devId === 'string' && auth) {
      const d = devices.get(devId);
      if (d?.binding && d.fullWorkspace && timingSafeEqual(d.hash, digest(auth))) {
        if (allowedUsers && !allowedUsers.has(d.owner)) {
          sessions.remove(d);
          return null;
        }
        return { owner: d.owner, sid: 'device', iatMs: 0, scope: 'device' };
      }
    }
    return null;
  }

  function proxyToChatApi(req, res, owner, overridePath = null, { pageUser = null, pageSession = null, authInfo = null, clientIp = '' } = {}) {
    if (!chatApiKey) {
      res.writeHead(503, {'Content-Type':'application/json'}).end(JSON.stringify({error:'Chat API not configured'}));
      return;
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const kl = k.toLowerCase();
      if ([
        'host',
        'connection',
        'x-amadeus-owner',
        'x-amadeus-page-user',
        'x-amadeus-page-session',
        'x-amadeus-session',
        'x-amadeus-cookie-iat',
        'x-amadeus-auth-scope',
        'x-amadeus-proxied',
        'x-amadeus-client-ip',
        'x-amadeus-internal-key',
        'x-amadeus-proxy-token',
        'cookie',
      ].includes(kl)) continue;
      headers[kl] = v;
    }
    headers['x-amadeus-internal-key'] = chatApiKey;
    headers['x-amadeus-proxied'] = '1';
    headers['x-amadeus-client-ip'] = clientIp || resolveClientIp(req);
    if (owner) headers['x-amadeus-owner'] = owner;
    if (authInfo?.sid) {
      headers['x-amadeus-session'] = authInfo.sid;
      headers['x-amadeus-cookie-iat'] = String(authInfo.iatMs || 0);
      headers['x-amadeus-auth-scope'] = authInfo.scope || 'app';
    }
    if (pageUser) headers['x-amadeus-page-user'] = pageUser;
    if (pageSession) headers['x-amadeus-page-session'] = pageSession;

    const targetPath = overridePath || req.url;
    const isSse =
      targetPath?.startsWith('/app/api/events') ||
      targetPath === '/app/node/v4/connect' ||
      targetPath === '/app/workspace/v1/connect';
    if (isSse) {
      req.setTimeout(0);
      res.setTimeout(0);
      req.socket?.setTimeout?.(0);
    }

    const method = String(req.method || 'GET').toUpperCase();
    const isNoBody = method === 'GET' || method === 'HEAD';
    const rawLen = req.headers['content-length'];
    const declaredLen = rawLen !== undefined ? Number(rawLen) : NaN;
    const canBufferForRetry = !isSse && (isNoBody || (Number.isFinite(declaredLen) && declaredLen >= 0 && declaredLen <= MAX_PROXY_RETRY_BODY));

    const HOP_BY_HOP_HEADERS = new Set([
      'connection',
      'keep-alive',
      'transfer-encoding',
      'te',
      'trailer',
      'upgrade',
      'proxy-authenticate',
      'proxy-authorization',
    ]);
    const sanitizeUpstreamHeaders = (rawHeaders) => {
      const out = {};
      if (!rawHeaders || typeof rawHeaders !== 'object') return out;
      for (const [k, v] of Object.entries(rawHeaders)) {
        if (v === undefined || HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
        out[k] = v;
      }
      return out;
    };

    if (!canBufferForRetry) {
      const upstream = http.request(
        { hostname: '127.0.0.1', port: chatApiPort, path: targetPath, method: req.method, headers },
        (upRes) => {
          res.writeHead(upRes.statusCode || 502, sanitizeUpstreamHeaders(upRes.headers));
          upRes.pipe(res);
        }
      );
      upstream.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, {'Content-Type':'application/json'}).end(JSON.stringify({error:'Chat API unavailable'}));
        } else {
          res.end();
        }
      });
      res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
      req.on('error', () => { upstream.destroy(); });
      req.pipe(upstream);
      return;
    }

    const maxAttempts = Math.max(1, Number(chatApiRetryAttempts) || 1);
    const retryDelay = Math.max(0, Number(chatApiRetryDelayMs) || 0);
    let clientClosed = false;
    let activeUpstream = null;
    let retryTimer = null;

    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        if (activeUpstream) { try { activeUpstream.destroy(); } catch {} activeUpstream = null; }
      }
    });

    const forwardBuffered = (bodyBuf, attempt) => {
      if (clientClosed || res.headersSent) return;
      const attemptHeaders = { ...headers };
      if (!isNoBody) {
        delete attemptHeaders['transfer-encoding'];
        attemptHeaders['content-length'] = String(bodyBuf.length);
      }
      let gotResponse = false;
      const upstream = http.request(
        { hostname: '127.0.0.1', port: chatApiPort, path: targetPath, method: req.method, headers: attemptHeaders },
        (upRes) => {
          gotResponse = true;
          res.writeHead(upRes.statusCode || 502, sanitizeUpstreamHeaders(upRes.headers));
          upRes.pipe(res);
        }
      );
      activeUpstream = upstream;
      upstream.on('error', (err) => {
        if (activeUpstream === upstream) activeUpstream = null;
        if (clientClosed) return;
        if (!gotResponse && !res.headersSent && attempt < maxAttempts - 1 && isRetryableUpstreamError(err, method, targetPath)) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            forwardBuffered(bodyBuf, attempt + 1);
          }, retryDelay);
          return;
        }
        if (!res.headersSent) {
          res.writeHead(502, {'Content-Type':'application/json'}).end(JSON.stringify({error:'Chat API unavailable'}));
        } else {
          res.end();
        }
      });
      if (!isNoBody && bodyBuf.length) upstream.write(bodyBuf);
      upstream.end();
    };

    if (isNoBody) {
      forwardBuffered(Buffer.alloc(0), 0);
      return;
    }

    const chunks = [];
    let total = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > MAX_PROXY_RETRY_BODY) {
        aborted = true;
        if (!res.headersSent) {
          res.writeHead(413, {'Content-Type':'application/json'}).end(JSON.stringify({error:'Request entity too large'}));
        }
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      aborted = true;
      if (!res.headersSent) {
        res.writeHead(400, {'Content-Type':'application/json'}).end(JSON.stringify({error:'Bad request'}));
      }
    });
    req.on('end', () => {
      if (aborted || clientClosed) return;
      forwardBuffered(Buffer.concat(chunks), 0);
    });
  }

  function clientMetaHeaders(req, clientIp) {
    const ua = String(req.headers['user-agent'] || '').slice(0, 256);
    return {
      'x-amadeus-client-ip': clientIp,
      ...(ua ? { 'x-amadeus-user-agent': ua } : {}),
    };
  }

  async function finalizeRelayAuthResponse(req, res, status, rawData, cookieKind) {
    const data = rawData && typeof rawData === 'object' ? { ...rawData } : {};
    const directive = data._setSession;
    delete data._setSession;

    const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
    if (status === 200 && directive && directive.owner) {
      const targetOwner = String(directive.owner);
      if (allowedUsers && !allowedUsers.has(targetOwner)) {
        await syncAllowedUsersFromChatApi();
      }
      if (allowedUsers && !allowedUsers.has(targetOwner)) {
        fail(403, 'Нет доступа к Amadeus');
      }
      const sid = directive.sessionId || '0';
      if (cookieKind === 'admin') {
        headers['Set-Cookie'] = makeAdminCookieHeader(targetOwner, req, { sessionId: sid });
      } else if (cookieKind === 'page') {
        headers['Set-Cookie'] = makePageCookieHeader(targetOwner, req, { sessionId: sid });
      } else {
        headers['Set-Cookie'] = makeAppCookieHeader(targetOwner, req, { sessionId: sid });
        if (directive.issueInvite) {
          const slot = Number.isInteger(Number(directive.slotNum)) && Number(directive.slotNum) >= 0
            ? String(Number(directive.slotNum))
            : '0';
          data.invite = `${targetOwner}.${slot}.${signInvite(targetOwner, slot)}`;
        }
      }
    }
    res.writeHead(status, headers).end(JSON.stringify(data));
  }

  async function audit(user, fields) {
    const dir = path.join(dataDir,uid(user));
    await mkdir(dir,{recursive:true,mode:0o700});
    await appendFile(path.join(dir,'events.jsonl'), JSON.stringify({time:new Date(clock()).toISOString(),...fields})+'\n',{mode:0o600});
  }
  function expire() {
    const now=clock();
    for(const device of devices.values())if(device.seen+120000<=now)sessions.remove(device);
  }
  const control = endpoint(async (route, auth, data) => {
    if (!timingSafeEqual(digest(auth), digest('Bearer '+adminKey))) fail(403,'Forbidden');
    expire();
    if (route === '/sessions/disconnect-owner') {
      const targetOwner = uid(data.user);
      let disconnected = 0;
      for (const d of [...devices.values()]) {
        if (d.owner === targetOwner) {
          sessions.remove(d);
          disconnected++;
        }
      }
      return { ok: true, disconnected };
    }
    const owner=uid(data.user);
    if(allowedUsers && !allowedUsers.has(owner)) fail(403,'User outside the pilot');
    if(route.startsWith('/enroll/')){
      const action=route.slice('/enroll/'.length);
      const result=enrollment.control(action,owner,data);
      if(['approve','deny','unpair'].includes(action))await audit(owner,{action,id:data.id,binding:result.binding});
      return result;
    }
    if(route==='/rules/get'||route==='/rules/set'){
      if(!rules)fail(503,'Notifications have not been configured');
      try{return route==='/rules/get'?await rules.get(owner):await rules.set(owner,data.type,data.rule);}
      catch(e){fail(400,e.message);}
    }
    if(route==='/devices'){
      const visible=[...devices.values()].filter(d=>d.owner===owner&&d.mounted&&d.tunnel&&!d.tunnel.destroyed);
      const describe=d=>({id:d.id,binding:d.binding||'',label:d.label||'',mode:d.consoleOnly?'console-only':'sshfs-powershell',multiShare:d.multiShare===true,shares:d.shares,mcps:Array.isArray(d.mcps)?d.mcps:[]});
      return {devices:visible.filter(d=>d.fullWorkspace).map(describe),consoleDevices:visible.map(describe)};
    }
    fail(404,'Unknown endpoint');
  });

  const publicApi = http.createServer({requestTimeout: 60000, headersTimeout: 15000}, async (req, res) => {
    const rawUrl = req.url || '/';
    if (!isCanonicalRequestUrl(rawUrl)) {
      res.writeHead(400, {'Content-Type':'application/json','Cache-Control':'no-store'})
        .end(JSON.stringify({ error: 'Некорректный URL запроса' }));
      return;
    }
    const urlPath = rawUrl.split('?')[0];
    const queryStr = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?')) : '';
    const host = extractRequestHost(req.headers.host);
    const origin = parsePublicOrigin();
    const isAdminHost = isAdminRequestHost(host);
    const clientIp = resolveClientIp(req);

    const isLoopbackInternal =
      isLoopbackRemote(req) &&
      (((req.method === 'GET' || req.method === 'HEAD') && (urlPath === '/app' || urlPath === '/app/')) ||
        (req.method === 'POST' && urlPath === '/device/workspace-heartbeat'));

    if (process.env.AMADEUS_CORE_ONLY === '1' && process.env.AMADEUS_LAN_ENABLED === '0' && !isHttpsRequest(req)) {
      if (!isLoopbackInternal) {
        res.writeHead(403, {'Content-Type':'application/json','Cache-Control':'no-store'})
          .end(JSON.stringify({ error: 'локальный http-доступ отключён в настройках core' }));
        return;
      }
    }

    const isAllowedLoopbackDirect = isLoopbackRemote(req) && (host === '127.0.0.1' || host === '::1');
    if (!isAllowedPublicHost(host) && !isAdminHost && !isLoopbackInternal && !isAllowedLoopbackDirect) {
      const status = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE' ? 403 : 405;
      res.writeHead(status, {'Content-Type':'application/json','Cache-Control':'no-store'})
        .end(JSON.stringify({ error: 'Недопустимый заголовок Host' }));
      return;
    }

    if ((urlPath.startsWith('/app/node/v4/') || urlPath.startsWith('/app/workspace/v1/')) &&
        process.env.AMADEUS_CORE_ONLY === '1' && process.env.AMADEUS_LAN_NODES === '0' && !isHttpsRequest(req)) {
      res.writeHead(403, {'Content-Type':'application/json','Cache-Control':'no-store'})
        .end(JSON.stringify({ error: 'подключение нод по http отключено в настройках core' }));
      return;
    }

    if (!isAdminHost && req.method === 'POST' && [
      '/app/node/v4/pair', '/app/node/v4/connect', '/app/node/v4/data',
      '/app/workspace/v1/pair', '/app/workspace/v1/connect', '/app/workspace/v1/data',
    ].includes(urlPath)) {
      return proxyToChatApi(req, res, null, urlPath, { clientIp });
    }

    // Kurisu Admin Panel (kurisu-admin.master-ferrari.com OR /admin/* OR /app/admin/*)
    if (isAdminHost || urlPath === '/admin' || urlPath.startsWith('/admin/') || urlPath === '/app/admin' || urlPath.startsWith('/app/admin/')) {
      try {
        expire();
        // Normalize virtual-host root paths and /app/admin/* alias to /admin/*
        let mappedPath = urlPath;
        if (urlPath === '/app/admin' || urlPath.startsWith('/app/admin/')) {
          mappedPath = urlPath.slice('/app'.length);
        } else if (isAdminHost && !urlPath.startsWith('/admin') && !urlPath.startsWith('/app/')) {
          if (urlPath === '/' || urlPath === '') mappedPath = '/admin/';
          else if (urlPath.startsWith('/framemono/')) mappedPath = '/app' + urlPath;
          else if (urlPath === '/admin.js' || urlPath === '/styles.css') mappedPath = '/admin' + urlPath;
          else if (urlPath.startsWith('/api/') || urlPath.startsWith('/auth/')) mappedPath = '/admin' + urlPath;
        }

        if (mappedPath === '/admin/auth/config' && req.method === 'GET') {
          const r = await callChatApiJson('GET', '/app/auth/config?scope=admin', null, null, clientMetaHeaders(req, clientIp));
          res.writeHead(r.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(r.data));
          return;
        }

        if (mappedPath.startsWith('/admin/auth/') && req.method === 'POST') {
          enforceBrowserCsrf(req);
          if (mappedPath === '/admin/auth/logout') {
            for (const cur of [
              ...verifyNamedCookieAll(req?.headers?.cookie, 'amadeus_admin'),
              ...verifyNamedCookieAll(req?.headers?.cookie, 'amadeus_app'),
            ]) {
              if (cur?.owner && cur.sid && cur.sid !== '0') {
                revokedSids.add(cur.sid);
                await callChatApiJson('POST', '/internal/auth/logout', { owner: cur.owner, sessionId: cur.sid }).catch(() => {});
              }
            }
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              'Set-Cookie': `amadeus_admin=; Path=/; HttpOnly${cookieSecureAttr(req)}; SameSite=Strict; Max-Age=0`,
            }).end(JSON.stringify({ ok: true }));
            return;
          }
          if (mappedPath === '/admin/auth/login-invite') {
            const data = await body(req);
            const inv = verifyInviteInfo(data.invite);
            if (!inv) fail(403, 'Неверный инвайт');
            if (inv.slotNum > 0) {
              const slotChk = await callChatApiJson('POST', '/internal/auth/verify-invite-slot', {
                owner: inv.owner,
                slotNum: inv.slotNum,
              }, null, clientMetaHeaders(req, clientIp));
              if (slotChk.status !== 200 || !slotChk.data?.ok) fail(403, 'Сессия инвайта отозвана');
            }
            const chk = await callChatApiJson('GET', '/admin/api/check', null, inv.owner, clientMetaHeaders(req, clientIp));
            if (chk.status !== 200 || !chk.data?.admin) fail(403, 'Доступ только для администраторов');
            const sessRes = await callChatApiJson('POST', '/internal/auth/issue-session', {
              owner: inv.owner,
              scope: 'admin',
              method: 'invite',
            }, null, clientMetaHeaders(req, clientIp)).catch(() => null);
            const sid = sessRes?.status === 200 && sessRes.data?.sessionId ? sessRes.data.sessionId : '0';
            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
              'Set-Cookie': makeAdminCookieHeader(inv.owner, req, { sessionId: sid }),
            }).end(JSON.stringify({ ok: true, owner: inv.owner }));
            return;
          }
          const data = await body(req);
          const r = await callChatApiJson('POST', mappedPath, data, null, clientMetaHeaders(req, clientIp));
          // Support both explicit _setSession and legacy { ok: true, owner } responses on verify-code / login-token
          if (
            r.status === 200 &&
            r.data?.ok &&
            r.data?.owner &&
            !r.data._setSession &&
            (mappedPath === '/admin/auth/login-token' || mappedPath === '/admin/auth/verify-code')
          ) {
            await finalizeRelayAuthResponse(
              req,
              res,
              r.status,
              { ...r.data, _setSession: { owner: r.data.owner, sessionId: r.data.sessionId || '0' } },
              'admin'
            );
            return;
          }
          await finalizeRelayAuthResponse(req, res, r.status, r.data, 'admin');
          return;
        }

        if (mappedPath.startsWith('/admin/api/')) {
          enforceBrowserCsrf(req);
          const authInfo = verifyAdminCookieInfo(req);
          if (!authInfo) fail(401, 'Требуется вход администратора');
          const owner = authInfo.owner;
          const isMutation = req.method === 'POST' && mappedPath.startsWith('/admin/api/users/');
          if (isMutation) {
            const data = await body(req);
            const r = await callChatApiJson('POST', mappedPath, data, owner, {
              ...clientMetaHeaders(req, clientIp),
              'x-amadeus-session': authInfo.sid,
              'x-amadeus-cookie-iat': String(authInfo.iatMs || 0),
              'x-amadeus-auth-scope': authInfo.scope,
            });
            if (r.status === 200) await syncAllowedUsersFromChatApi();
            res.writeHead(r.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(r.data));
            return;
          }
          proxyToChatApi(req, res, owner, mappedPath + queryStr, { authInfo, clientIp });
          return;
        }
        if (
          req.method === 'GET' &&
          (
            /^\/app\/framemono\/[A-Za-z0-9._-]+\.js$/.test(mappedPath) ||
            /^\/app\/framemono\/fonts\/[A-Za-z0-9._-]+\.(?:ttf|woff2)$/.test(mappedPath) ||
            /^\/app\/modules\/[A-Za-z0-9._-]+\.js$/.test(mappedPath) ||
            [
              '/admin',
              '/admin/',
              '/admin/admin.js',
              '/admin/styles.css',
              '/app/styles.css',
              '/app/framemono/style.css',
            ].includes(mappedPath)
          )
        ) {
          proxyToChatApi(req, res, null, mappedPath + queryStr, { clientIp });
          return;
        }
        fail(404, 'Unknown admin route');
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(error.status || 500, {'Content-Type':'application/json','Cache-Control':'no-store'})
            .end(JSON.stringify({error: error.status ? error.message : 'Admin relay error'}));
        }
      }
      return;
    }

    // Amadeus v2 App routes (/app, /app/*)
    if (urlPath === '/app' || urlPath.startsWith('/app/')) {
      try {
        expire();
        if (urlPath === '/app/login' && req.method === 'POST') {
          enforceBrowserCsrf(req);
          const data = await body(req);
          const inv = verifyInviteInfo(data.invite);
          if (!inv) fail(403, 'Invalid or unauthorized invitation');
          let sid = '0';
          if (inv.slotNum > 0) {
            const slotChk = await callChatApiJson('POST', '/internal/auth/verify-invite-slot', {
              owner: inv.owner,
              slotNum: inv.slotNum,
            }, null, clientMetaHeaders(req, clientIp));
            if (slotChk.status !== 200 || !slotChk.data?.ok) fail(403, 'Invalid or revoked invitation');
            sid = slotChk.data.sessionId || '0';
          } else {
            const sessRes = await callChatApiJson('POST', '/internal/auth/issue-session', {
              owner: inv.owner,
              scope: 'desktop',
              method: 'invite',
            }, null, clientMetaHeaders(req, clientIp)).catch(() => null);
            if (sessRes?.status === 200 && sessRes.data?.sessionId) sid = sessRes.data.sessionId;
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': makeAppCookieHeader(inv.owner, req, { sessionId: sid }),
          }).end(JSON.stringify({ ok: true, owner: inv.owner }));
          return;
        }
        if (urlPath === '/app/logout' && req.method === 'POST') {
          enforceBrowserCsrf(req);
          const allMatched = [
            ...verifyNamedCookieAll(req?.headers?.cookie, 'amadeus_app'),
            ...verifyNamedCookieAll(req?.headers?.cookie, 'amadeus_admin'),
          ];
          for (const cur of allMatched) {
            if (cur?.owner && cur.sid && cur.sid !== '0') {
              revokedSids.add(cur.sid);
              await callChatApiJson('POST', '/internal/auth/logout', { owner: cur.owner, sessionId: cur.sid }).catch(() => {});
            }
          }
          const sec = cookieSecureAttr(req);
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': [
              `amadeus_app=; Path=/app; HttpOnly${sec}; SameSite=Strict; Max-Age=0`,
              `amadeus_controller=; Path=/app/api/console; HttpOnly${sec}; SameSite=Strict; Max-Age=0`,
              `amadeus_admin=; Path=/; HttpOnly${sec}; SameSite=Strict; Max-Age=0`,
              clearPageCookieHeader(req),
            ],
          }).end(JSON.stringify({ ok: true }));
          return;
        }
        if (urlPath === '/app/page-sso' && req.method === 'GET') {
          const sfs = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
          const parsedUrl = new URL(req.url, origin);
          const nextPath = String(parsedUrl.searchParams.get('next') || '').trim();
          const safeNext = /^\/[a-zA-Z0-9_]{3,32}\/[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/.test(nextPath)
            ? nextPath
            : '/app/';
          const appInfo = sfs === 'cross-site' ? null : verifyAppCookieInfo(req);
          if (appInfo?.owner) {
            const sessRes = await callChatApiJson('POST', '/internal/auth/issue-session', {
              owner: appInfo.owner,
              scope: 'page',
              method: 'sso',
            }, null, clientMetaHeaders(req, clientIp)).catch(() => null);
            const pageSid = sessRes?.status === 200 && sessRes.data?.sessionId ? sessRes.data.sessionId : '0';
            res.writeHead(302, {
              Location: safeNext,
              'Cache-Control': 'no-store',
              'Set-Cookie': makePageCookieHeader(appInfo.owner, req, { sessionId: pageSid }),
            }).end();
          } else {
            res.writeHead(302, {
              Location: safeNext === '/app/' ? '/app/' : `${safeNext}?login=1`,
              'Cache-Control': 'no-store',
            }).end();
          }
          return;
        }
        if (urlPath === '/app/auth/config' && req.method === 'GET') {
          const r = await callChatApiJson('GET', '/app/auth/config?scope=app', null, null, clientMetaHeaders(req, clientIp));
          res.writeHead(r.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(r.data));
          return;
        }
        if (urlPath.startsWith('/app/auth/') && req.method === 'POST') {
          enforceBrowserCsrf(req);
          const data = await body(req);
          const r = await callChatApiJson('POST', urlPath, data, null, clientMetaHeaders(req, clientIp));
          await finalizeRelayAuthResponse(req, res, r.status, r.data, 'app');
          return;
        }
        if (urlPath === '/app/login-code' && req.method === 'POST') {
          enforceBrowserCsrf(req);
          const data = await body(req);
          const r = await callChatApiJson(
            'POST',
            '/internal/login-code/redeem',
            { code: data.code, ...(data.target ? { target: data.target } : {}) },
            null,
            clientMetaHeaders(req, clientIp)
          );
          if (r.status !== 200 || !r.data?.ok || !r.data?.owner) {
            res.writeHead(r.status || 403, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
            }).end(JSON.stringify(r.data?.error ? r.data : { error: 'Неверный код' }));
            return;
          }
          const owner = String(r.data.owner);
          const slotNum = Number.isInteger(Number(r.data.slotNum)) && Number(r.data.slotNum) > 0
            ? Number(r.data.slotNum)
            : (Number.isInteger(Number(r.data.topic)) && Number(r.data.topic) >= 0 ? Number(r.data.topic) : 0);
          await finalizeRelayAuthResponse(
            req,
            res,
            200,
            {
              ok: true,
              owner,
              _setSession: {
                owner,
                sessionId: r.data.sessionId || '0',
                slotNum,
                issueInvite: true,
              },
            },
            'app'
          );
          return;
        }
        if (urlPath === '/app/device/file-claim' && req.method === 'POST') {
          const data = await body(req);
          const d = devices.get(data.device);
          if (!d?.binding || !d.mounted || !d.tunnel || d.tunnel.destroyed ||
              (allowedUsers && !allowedUsers.has(d.owner)) ||
              !timingSafeEqual(d.hash, digest(req.headers.authorization || '')) ||
              !fileAuth.consume(data.permit, d.owner, d.id, data.target)) fail(403, 'нет разрешения');
          res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'}).end('{"ok":true}');
          return;
        }
        if (urlPath === '/app/api/owner-files') {
          const authInfo = verifyAppCookieInfo(req);
          if (!authInfo) fail(401, 'требуется вход');
          const owner = authInfo.owner;
          if (req.method !== 'POST') fail(403, 'доступ запрещён');
          enforceBrowserCsrf(req);
          if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(403, 'доступ запрещён');
          const { device, op, path: filePath, offset = 0 } = await body(req);
          if (!['list','read'].includes(op) || typeof filePath !== 'string' || !filePath ||
              Buffer.byteLength(filePath) > 8192 || !Number.isSafeInteger(offset) || offset < 0) fail(400, 'неверный запрос');
          const d = devices.get(device);
          if (!d?.binding || d.owner !== owner || !d.mounted || !d.tunnel || d.tunnel.destroyed) fail(404, 'пк не подключён');
          const target = JSON.stringify({ op, path: filePath, offset });
          const permit = fileAuth.issue(owner, device, target);
          try {
            const result = await callChatApiJson('POST', urlPath, { device, target, permit }, owner, {
              ...clientMetaHeaders(req, clientIp),
              'x-amadeus-session': authInfo.sid,
              'x-amadeus-cookie-iat': String(authInfo.iatMs || 0),
              'x-amadeus-auth-scope': authInfo.scope,
            });
            res.writeHead(result.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(result.data));
          } finally {
            fileAuth.discard(permit);
          }
          return;
        }
        if (urlPath === '/app/device/console-claim' && req.method === 'POST') {
          const data = await body(req);
          const result = claimConsoleGrant(req.headers.authorization || '', data);
          res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(result));
          return;
        }
        if (urlPath === '/app/device/mcps' && req.method === 'POST') {
          const data = await body(req);
          const auth = req.headers.authorization || '';
          const d = devices.get(data.device);
          if (!d?.binding || !(d.fullWorkspace || d.consoleOnly) || (allowedUsers && !allowedUsers.has(d.owner)) || !timingSafeEqual(d.hash, digest(auth))) {
            fail(403, 'Device disconnected');
          }
          d.mcps = sanitizeMcps(data.mcps);
          d.savedAt = 0;
          sessions.heartbeat(d);
          res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'})
            .end(JSON.stringify({ok: true, count: d.mcps.length}));
          return;
        }
        if (urlPath === '/app/device/shares' && req.method === 'POST') {
          const data = await body(req);
          const auth = req.headers.authorization || '';
          const d = devices.get(data.device);
          if (!d?.binding || !d.fullWorkspace || (allowedUsers && !allowedUsers.has(d.owner)) || !timingSafeEqual(d.hash, digest(auth))) {
            fail(403, 'Device disconnected');
          }
          d.shares = sanitizeShares(data.shares, true);
          d.multiShare = true;
          d.savedAt = 0;
          sessions.heartbeat(d);
          res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'})
            .end(JSON.stringify({ok: true, count: d.shares.length, shares: d.shares}));
          return;
        }
        if (urlPath === '/app/auth' && req.method === 'POST') {
          const data = await body(req);
          const devId = data.device || req.headers['x-amadeus-device'];
          const auth = data.token ? `Bearer ${data.token}` : (req.headers.authorization || '');
          const d = devices.get(devId);
          if (!d?.binding || !d.fullWorkspace || (allowedUsers && !allowedUsers.has(d.owner)) || !timingSafeEqual(d.hash, digest(auth))) {
            fail(403, 'Device disconnected');
          }
          const sessRes = await callChatApiJson('POST', '/internal/auth/issue-session', {
            owner: d.owner,
            scope: 'desktop',
            method: 'device',
          }, null, clientMetaHeaders(req, clientIp)).catch(() => null);
          const sid = sessRes?.status === 200 && sessRes.data?.sessionId ? sessRes.data.sessionId : '0';
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': makeAppCookieHeader(d.owner, req, { sessionId: sid }),
          }).end(JSON.stringify({ ok: true, owner: d.owner }));
          return;
        }
        if (req.method === 'GET' && urlPath.startsWith('/app/clients/')) {
          const authInfo = resolveAppAuth(req);
          if (!authInfo) {
            const accept = String(req.headers.accept || '');
            if (accept.includes('text/html') || urlPath.endsWith('/') || !/\.[a-z0-9]+$/i.test(urlPath)) {
              res.writeHead(302, { Location: '/app/', 'Cache-Control': 'no-store' }).end();
              return;
            }
            fail(401, 'Authentication required');
          }
          proxyToChatApi(req, res, authInfo.owner, urlPath + queryStr, { authInfo, clientIp });
          return;
        }
        if (urlPath.startsWith('/app/api/')) {
          enforceBrowserCsrf(req);
          const authInfo = urlPath.startsWith('/app/api/console/') ? verifyAppCookieInfo(req) : resolveAppAuth(req);
          if (!authInfo) fail(401, 'Authentication required');
          const owner = authInfo.owner;
          if (urlPath.startsWith('/app/api/console/') && req.method === 'POST') {
            if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(415, 'требуется json');
            if (urlPath === '/app/api/console/open') {
              const reqData = await body(req);
              const { device, target, project } = reqData || {};
              if (typeof device === 'string' && device.startsWith('ws:')) {
                const wsPayload = { device, target, ...(project !== undefined ? { project } : {}) };
                const result = await callChatApiJson('POST', urlPath, wsPayload, owner, {
                  ...clientMetaHeaders(req, clientIp),
                  'x-amadeus-session': authInfo.sid,
                  'x-amadeus-cookie-iat': String(authInfo.iatMs || 0),
                  'x-amadeus-auth-scope': authInfo.scope,
                });
                res.writeHead(result.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(result.data));
                return;
              }
              const d = devices.get(device);
              if (!d?.binding || d.owner !== owner || !d.tunnel || d.tunnel.destroyed || !d.mounted) fail(404, 'пк не подключён');
              if (!['home','project'].includes(target) || (target === 'project' && !d.fullWorkspace)) fail(400, 'неверная среда');
              const permit = consoleAuth.issue(owner, device, target);
              let result;
              try {
                result = await callChatApiJson('POST', urlPath, { device, target, permit }, owner, {
                  ...clientMetaHeaders(req, clientIp),
                  'x-amadeus-session': authInfo.sid,
                  'x-amadeus-cookie-iat': String(authInfo.iatMs || 0),
                  'x-amadeus-auth-scope': authInfo.scope,
                });
              } catch (err) {
                consoleAuth.discard(permit);
                throw err;
              }
              if (result.status !== 200) consoleAuth.discard(permit);
              res.writeHead(result.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(result.data));
              return;
            }
          }
          // When user revokes sessions via /app/api/auth/sessions/*, immediately sync Relay cache
          if (req.method === 'POST' && urlPath.startsWith('/app/api/auth/sessions')) {
            const reqData = await body(req);
            const result = await callChatApiJson('POST', urlPath, reqData, owner, {
              ...clientMetaHeaders(req, clientIp),
              'x-amadeus-session': authInfo.sid,
              'x-amadeus-cookie-iat': String(authInfo.iatMs || 0),
              'x-amadeus-auth-scope': authInfo.scope,
            });
            if (result.status === 200) await syncAllowedUsersFromChatApi();
            res.writeHead(result.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(result.data));
            return;
          }
          proxyToChatApi(req, res, owner, urlPath + queryStr, { authInfo, clientIp });
          return;
        }
        if (
          req.method === 'GET' &&
          (
            /^\/app\/framemono\/[A-Za-z0-9._-]+\.js$/.test(urlPath) ||
            /^\/app\/framemono\/fonts\/[A-Za-z0-9._-]+\.(?:ttf|woff2)$/.test(urlPath) ||
            /^\/app\/modules\/[A-Za-z0-9._-]+\.js$/.test(urlPath) ||
            /^\/app\/sdk\/[A-Za-z0-9._-]+\.(?:js|css|json)$/.test(urlPath) ||
            [
              '/app',
              '/app/',
              '/app/manifest.json',
              '/app/sw.js',
              '/app/styles.css',
              '/app/app.js',
              '/app/snapshot.js',
              '/app/kas1.js',
              '/app/midi.js',
              '/app/framemono/style.css',
              '/app/assets/kurisu.kasc',
              '/app/assets/hacking-to-the-gate.mid',
              '/app/assets/apple-touch-icon.png',
              '/app/assets/icon-192.png',
              '/app/assets/icon-512.png',
            ].includes(urlPath)
          )
        ) {
          proxyToChatApi(req, res, null, urlPath + queryStr, { clientIp });
          return;
        }
        fail(404, 'Unknown app route');
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(error.status || 500, {'Content-Type':'application/json','Cache-Control':'no-store'})
            .end(JSON.stringify({error: error.status ? error.message : 'App relay error'}));
        }
      }
      return;
    }

    // Public read-only chat snapshots (/snapshots/<id>, /snapshots/<id>/data, /snapshots/<id>/media/<fileId>)
    if (isAllowedPublicHost(host) && ['GET', 'HEAD'].includes(req.method) &&
        /^\/snapshots\/[a-zA-Z0-9_-]{1,64}(?:\/(?:data|media\/[a-zA-Z0-9_-]{1,32}))?\/?$/.test(urlPath)) {
      return proxyToChatApi(req, res, null, urlPath + queryStr, { clientIp });
    }

    // Amadeus Web Pages auth endpoints (separate amadeus_page cookie; never touches amadeus_app)
    if (isAllowedPublicHost(host) && urlPath.startsWith('/_page-api/auth/')) {
      try {
        if (urlPath === '/_page-api/auth/config' && req.method === 'GET') {
          const r = await callChatApiJson('GET', '/app/auth/config?scope=page', null, null, clientMetaHeaders(req, clientIp));
          res.writeHead(r.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(r.data));
          return;
        }
        if (req.method !== 'POST') fail(405, 'Use POST');
        enforceBrowserCsrf(req);
        if (urlPath === '/_page-api/auth/request-code') {
          const data = await body(req);
          const r = await callChatApiJson('POST', '/app/auth/request-code', { target: data.target, scope: 'page' }, null, clientMetaHeaders(req, clientIp));
          res.writeHead(r.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(r.data));
          return;
        }
        if (urlPath === '/_page-api/auth/verify-code') {
          const data = await body(req);
          const r = await callChatApiJson(
            'POST',
            '/internal/login-code/redeem',
            { code: data.code, scope: 'page', ...(data.target ? { target: data.target } : {}) },
            null,
            clientMetaHeaders(req, clientIp)
          );
          if (r.status !== 200 || !r.data?.ok || !r.data?.owner) {
            res.writeHead(r.status || 403, {'Content-Type':'application/json','Cache-Control':'no-store'})
              .end(JSON.stringify(r.data?.error ? r.data : { error: 'Неверный код' }));
            return;
          }
          const pageOwner = String(r.data.owner);
          await finalizeRelayAuthResponse(
            req,
            res,
            200,
            {
              ok: true,
              owner: pageOwner,
              _setSession: { owner: pageOwner, sessionId: r.data.sessionId || '0' },
            },
            'page'
          );
          return;
        }
        if (urlPath === '/_page-api/auth/logout') {
          for (const curPage of verifyNamedCookieAll(req?.headers?.cookie, 'amadeus_page')) {
            if (curPage?.owner && curPage.sid && curPage.sid !== '0') {
              revokedSids.add(curPage.sid);
              await callChatApiJson('POST', '/internal/auth/logout', { owner: curPage.owner, sessionId: curPage.sid }).catch(() => {});
            }
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': clearPageCookieHeader(req),
          }).end(JSON.stringify({ ok: true }));
          return;
        }
        const data = await body(req);
        const r = await callChatApiJson(
          'POST',
          '/app/auth/' + urlPath.slice('/_page-api/auth/'.length),
          { ...data, scope: 'page' },
          null,
          clientMetaHeaders(req, clientIp)
        );
        await finalizeRelayAuthResponse(req, res, r.status, r.data, 'page');
        return;
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(error.status || 500, {'Content-Type':'application/json','Cache-Control':'no-store'})
            .end(JSON.stringify({ error: error.status ? error.message : 'Page auth error' }));
        }
      }
      return;
    }

    // Amadeus Web Pages SDK assets, sandboxed frame, runtime API, and /<username>/<pagename>
    if (isAllowedPublicHost(host)) {
      if (['GET', 'HEAD'].includes(req.method) && (urlPath === '/_page-sdk/bridge.js' || urlPath === '/_page-sdk/shell.js')) {
        return proxyToChatApi(req, res, null, urlPath, { clientIp });
      }
      if (['GET', 'HEAD'].includes(req.method) && /^\/_page-frame\/[a-z0-9]{8,32}$/.test(urlPath)) {
        const pg = verifyPageCookieInfo(req);
        return proxyToChatApi(req, res, null, urlPath, { pageUser: pg?.owner || null, pageSession: pg?.sid || null, clientIp });
      }
      if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) && /^\/_page-assets\/[a-z0-9]{8,32}\/.+$/.test(urlPath)) {
        const pg = verifyPageCookieInfo(req);
        return proxyToChatApi(req, res, null, urlPath + queryStr, { pageUser: pg?.owner || null, pageSession: pg?.sid || null, clientIp });
      }
      if (['GET', 'POST'].includes(req.method) && /^\/_page-api\/[a-z0-9]{8,32}\/(?:me|sql|batch|usage|rpc|sync|assets)$/.test(urlPath)) {
        if (req.method === 'POST') enforceBrowserCsrf(req);
        const pg = verifyPageCookieInfo(req);
        return proxyToChatApi(req, res, null, urlPath, { pageUser: pg?.owner || null, pageSession: pg?.sid || null, clientIp });
      }
      if (['GET', 'HEAD'].includes(req.method) &&
          /^\/[a-zA-Z0-9_]{3,32}\/[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?\/?$/.test(urlPath) &&
          !/^\/(?:app|admin|internal|api|auth|health|device|enroll|assets|web-assets|snapshots|dist|downloads|static|help|cdn-cgi|console|plugins|_page-api|_page-sdk|_page-frame|_page-assets)\//.test(urlPath.toLowerCase())) {
        const pg = verifyPageCookieInfo(req);
        return proxyToChatApi(req, res, null, urlPath, { pageUser: pg?.owner || null, pageSession: pg?.sid || null, clientIp });
      }
    }


    // Legacy & active device API routes (100% backward compatible)
    try {
      if (req.method !== 'POST') fail(405, 'Use POST');
      expire();
      const data = await body(req, { requireJson: urlPath !== '/device/workspace-heartbeat' });
      const auth = req.headers.authorization || '';
      let result;
      if (urlPath === '/device/pair') {
        if (typeof data.invite !== 'string' || !Array.isArray(data.shares)) fail(400, 'Invalid workspace');
        const invInfo = verifyInviteInfo(data.invite);
        if (!invInfo) fail(403, 'Invalid invitation');
        if (invInfo.slotNum > 0 && chatApiKey) {
          const slotChk = await callChatApiJson('POST', '/internal/auth/verify-invite-slot', {
            owner: invInfo.owner,
            slotNum: invInfo.slotNum,
          }, null, clientMetaHeaders(req, clientIp));
          if (slotChk.status !== 200 || !slotChk.data?.ok) fail(403, 'Invalid invitation');
        }
        const multiShare = data.multiShare === true;
        let shares = [];
        if (data.mode === 'console-only') {
          if (data.shares.length) fail(400, 'Invalid console enrollment');
        } else {
          if (data.mode !== 'sshfs-powershell') fail(400, 'Open the current Amadeus client');
          shares = sanitizeShares(data.shares, multiShare);
        }
        const mcps = sanitizeMcps(data.mcps);
        const session = enrollment.pair(data, shares, mcps, multiShare);
        if (session.device) {
          session.hostKey = readFileSync('/opt/kurisu-connect/workspace_host.pub', 'utf8').trim();
          await audit(session.user, {action: 'ssh-enrollment', device: session.device});
        }
        result = session;
      } else {
        const d = devices.get(data.device);
        if (!d?.binding || !(d.fullWorkspace || d.consoleOnly) || (allowedUsers && !allowedUsers.has(d.owner)) || !timingSafeEqual(d.hash, digest(auth))) {
          if (d && allowedUsers && !allowedUsers.has(d.owner)) sessions.remove(d);
          fail(403, 'Device disconnected');
        }
        if (urlPath === '/device/close') { sessions.remove(d); result = {ok: true}; }
        else if (urlPath === '/device/console-claim') {
          result = claimConsoleGrant(auth, data);
        } else if (urlPath === '/device/mcps') {
          d.mcps = sanitizeMcps(data.mcps);
          d.savedAt = 0;
          sessions.heartbeat(d);
          result = {ok: true, count: d.mcps.length};
        } else if (urlPath === '/device/shares') {
          if (!d.fullWorkspace) fail(403, 'Device disconnected');
          d.shares = sanitizeShares(data.shares, true);
          d.multiShare = true;
          d.savedAt = 0;
          sessions.heartbeat(d);
          result = {ok: true, count: d.shares.length, shares: d.shares};
        } else if (urlPath === '/device/workspace-heartbeat') {
          sessions.heartbeat(d);
          if (data.ready === true && d.tunnel && !d.tunnel.destroyed) {
            d.mounted = true;
            if (!d.confirmed) { d.confirmed = true; await rules?.connected(d.owner); }
          }
          result = {ok: true};
        } else {
          fail(404, 'Unknown endpoint');
        }
      }
      res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(error.status || 500, {'Content-Type':'application/json','Cache-Control':'no-store'})
        .end(JSON.stringify({error: error.status ? error.message : 'Relay error'}));
    }
  });

  publicApi.on('upgrade',(req,socket,head)=>{
    if (!isCanonicalRequestUrl(req.url || '')) {
      socket.destroy();
      return;
    }
    if (process.env.AMADEUS_CORE_ONLY === '1' && process.env.AMADEUS_LAN_ENABLED === '0' && !isHttpsRequest(req)) {
      socket.destroy();
      return;
    }
    const host = extractRequestHost(req.headers.host);
    const isAllowedLoopbackDirect = isLoopbackRemote(req) && (host === '127.0.0.1' || host === '::1');
    if (!isAllowedPublicHost(host) && !isAdminRequestHost(host) && !isAllowedLoopbackDirect) {
      socket.destroy();
      return;
    }
    expire();
    const d=devices.get(req.headers['x-amadeus-device']);
    if(req.url!=='/device/next'||req.method!=='GET'||!d?.binding||!(d.fullWorkspace||d.consoleOnly)||d.tunnel||
      (allowedUsers && !allowedUsers.has(d.owner))||
      req.headers['sec-websocket-version']!=='13'||typeof req.headers['sec-websocket-key']!=='string'||
      !timingSafeEqual(d.hash,digest(req.headers.authorization||''))||
      req.headers.upgrade?.toLowerCase()!=='websocket'){socket.destroy();return;}
    d.tunnel=socket;d.mounted=false;
    const headers={};
    for(const name of ['sec-websocket-key','sec-websocket-version','authorization','x-amadeus-device'])
      headers[name]=req.headers[name];
    const proxy=http.request({hostname:'127.0.0.1',port:24784,path:'/device/next',
      headers:{...headers,'x-amadeus-workspace-mode':d.consoleOnly?'console-only':'project',connection:'Upgrade',upgrade:'websocket'}});
    let upstream;
    const end=()=>{if(d.tunnel===socket){delete d.tunnel;d.mounted=false;}upstream?.destroy();proxy.destroy();socket.destroy();};
    socket.on('error',end);socket.once('close',end);proxy.once('error',end);
    proxy.once('response',r=>{r.resume();end();});
    proxy.once('upgrade',(res,peer,extra)=>{
      upstream=peer;
      if(socket.destroyed||devices.get(d.id)!==d){end();return;}
      peer.on('error',end);peer.once('close',end);
      const accept=res.headers['sec-websocket-accept'];
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
      if(head.length)peer.write(head);if(extra.length)socket.write(extra);
      socket.pipe(peer);peer.pipe(socket);
    });
    proxy.end();
  });
  return {control,publicApi,syncAllowedUsersFromChatApi};
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const dataDir=path.resolve(process.env.KURISU_DATA || 'relay-data');
  const bot=process.env.KURISU_REMINDER_BOT_TOKEN;
  const allowed=new Set((process.env.KURISU_TELEGRAM_USERS||'').split(',').map(v=>v.trim()).filter(v=>/^[1-9][0-9]{0,18}$/.test(v)));
  let chatApiKey = '';
  if (process.env.CREDENTIALS_DIRECTORY) {
    try { chatApiKey = readFileSync(path.join(process.env.CREDENTIALS_DIRECTORY, 'chat_api_key'), 'utf8').trim(); } catch {}
  }
  // Reminder integration is an optional host module, loaded only when configured.
  const rules=bot&&allowed.size?(await import('./rules.mjs')).createRules(dataDir,{allowed,async send(user,text){
    const resp=await fetch('https://api.telegram.org/bot'+bot+'/sendMessage',{method:'POST',redirect:'error',
      headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:user,text}),signal:AbortSignal.timeout(8000)});
    if(!resp.ok||!(await resp.json()).ok)throw Error('Delivery failed');
  }}):undefined;
  if(!allowed.size && !chatApiKey && process.env.AMADEUS_CORE_ONLY !== '1') {
    throw new Error('KURISU_TELEGRAM_USERS must list at least one authorized Telegram ID');
  }
  const {control,publicApi,syncAllowedUsersFromChatApi}=createRelay({adminKey:process.env.KURISU_CONTROL_KEY,dataDir,rules,allowedUsers:allowed,chatApiKey});
  publicApi.listen(24781,process.env.AMADEUS_RELAY_HOST || '127.0.0.1'); control.listen(24782,'127.0.0.1');
  if (chatApiKey) {
    syncAllowedUsersFromChatApi();
    setTimeout(() => syncAllowedUsersFromChatApi(), 1500).unref();
    setInterval(() => syncAllowedUsersFromChatApi(), 10000).unref();
  }
  if(rules){
    let busy=false;
    setInterval(async()=>{if(busy)return;busy=true;try{await rules.tick();}finally{busy=false;}},10000).unref();
  }
}
