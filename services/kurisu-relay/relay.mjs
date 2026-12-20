import http from 'node:http';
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
async function body(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 200000) fail(413, 'Request too large');
    chunks.push(chunk);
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
  if (typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

export function createRelay({adminKey, dataDir, clock = Date.now, rules, allowedUsers, chatApiKey = '', chatApiPort = 24785, chatApiRetryAttempts = 16, chatApiRetryDelayMs = 350}) {
  if (typeof adminKey !== 'string' || adminKey.length < 32) throw new Error('A private control key of at least 32 characters is required');
  const sessions=deviceSessions(dataDir,clock,allowedUsers),{devices}=sessions;
  const enrollment=createEnrollment({adminKey,dataDir,clock,allowedUsers,sessions});

  const consoleAuth = consoleAccess(clock);
  const fileAuth = consoleAccess(clock);
  function claimConsoleGrant(auth, data) {
    const d = devices.get(data.device);
    if (!d?.binding || !(d.fullWorkspace || d.consoleOnly) || !timingSafeEqual(d.hash, digest(auth))) {
      fail(403, 'Device disconnected');
    }
    if (!d.mounted || !d.tunnel || d.tunnel.destroyed || !consoleAuth.consume(data.permit, d.owner, d.id, data.target)) {
      fail(403, 'console grant rejected');
    }
    return { ok: true };
  }
  const signInvite = (owner, topic) =>
    createHmac('sha256', adminKey).update(`kurisu-invite-v1/${owner}/${topic}`).digest('base64url');
  const signAppCookie = (owner, expSec) =>
    createHmac('sha256', adminKey).update(`amadeus-app-v1/${owner}/${expSec}`).digest('base64url');
  const signPageCookie = (owner, expSec) =>
    createHmac('sha256', adminKey).update(`amadeus-page-v1/${owner}/${expSec}`).digest('base64url');

  function verifyInviteOwner(invite) {
    if (typeof invite !== 'string') return null;
    const m = invite.match(/^([1-9][0-9]{0,18})\.(0|[1-9][0-9]{0,15})\.([A-Za-z0-9_-]{43})$/);
    if (!m) return null;
    const [, owner, topic, sig] = m;
    if (allowedUsers && !allowedUsers.has(owner)) return null;
    const expected = signInvite(owner, topic);
    if (!timingSafeEqual(digest(sig), digest(expected))) return null;
    return owner;
  }

  function isHttpsRequest(req) {
    if (req?.socket?.encrypted) return true;
    const xfp = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (xfp === 'https') return true;
    const cfv = String(req?.headers?.['cf-visitor'] || '');
    if (cfv.includes('"https"')) return true;
    return false;
  }

  function adminCookieSecureAttr(req) {
    if (process.env.AMADEUS_CORE_ONLY === '1' && req && !isHttpsRequest(req)) return '';
    return '; Secure';
  }

  function makeAppCookieHeader(owner) {
    const expSec = Math.floor(clock() / 1000) + 30 * 24 * 3600;
    const sig = signAppCookie(owner, expSec);
    return `amadeus_app=${owner}.${expSec}.${sig}; Path=/app; HttpOnly; Secure; SameSite=Strict; Max-Age=${30 * 24 * 3600}`;
  }

  function makeAdminCookieHeader(owner, req = null) {
    const expSec = Math.floor(clock() / 1000) + 7 * 24 * 3600;
    const sig = signAppCookie(owner, expSec);
    return `amadeus_admin=${owner}.${expSec}.${sig}; Path=/; HttpOnly${adminCookieSecureAttr(req)}; SameSite=Lax; Max-Age=${7 * 24 * 3600}`;
  }

  function verifySignedCookieValue(raw) {
    if (typeof raw !== 'string') return null;
    const m = raw.match(/^([1-9][0-9]{0,18})\.(\d{9,15})\.([A-Za-z0-9_-]{43})$/);
    if (!m) return null;
    const [, owner, expStr, sig] = m;
    if (Number(expStr) * 1000 <= clock()) return null;
    if (allowedUsers && !allowedUsers.has(owner)) return null;
    const expected = signAppCookie(owner, expStr);
    if (!timingSafeEqual(digest(sig), digest(expected))) return null;
    return owner;
  }

  function makePageCookieHeader(owner) {
    const expSec = Math.floor(clock() / 1000) + 30 * 24 * 3600;
    const sig = signPageCookie(owner, expSec);
    return `amadeus_page=${owner}.${expSec}.${sig}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 24 * 3600}`;
  }

  function clearPageCookieHeader() {
    return 'amadeus_page=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0';
  }

  function verifyPageCookie(req) {
    const cookies = parseCookies(req.headers.cookie);
    const raw = cookies.amadeus_page;
    if (typeof raw !== 'string') return null;
    const m = raw.match(/^([1-9][0-9]{0,18})\.(\d{9,15})\.([A-Za-z0-9_-]{43})$/);
    if (!m) return null;
    const [, owner, expStr, sig] = m;
    if (Number(expStr) * 1000 <= clock()) return null;
    if (allowedUsers && !allowedUsers.has(owner)) return null;
    const expected = signPageCookie(owner, expStr);
    if (!timingSafeEqual(digest(sig), digest(expected))) return null;
    return owner;
  }

  function verifyAppCookie(req) {
    const cookies = parseCookies(req.headers.cookie);
    return verifySignedCookieValue(cookies.amadeus_app) || verifySignedCookieValue(cookies.amadeus_admin);
  }

  function verifyAdminCookie(req) {
    const cookies = parseCookies(req.headers.cookie);
    return verifySignedCookieValue(cookies.amadeus_admin) || verifySignedCookieValue(cookies.amadeus_app);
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

  async function callChatApiJson(method, apiPath, payload = null, owner = null) {
    if (!chatApiKey) fail(503, 'Chat API not configured');
    const bodyStr = payload !== null ? JSON.stringify(payload) : '';
    const maxAttempts = Math.max(1, Number(chatApiRetryAttempts) || 1);
    const retryDelay = Math.max(0, Number(chatApiRetryDelayMs) || 0);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await new Promise((resolve, reject) => {
          const headers = { 'x-amadeus-internal-key': chatApiKey };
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

  async function syncAllowedUsersFromChatApi() {
    if (!chatApiKey || !allowedUsers) return;
    try {
      const r = await callChatApiJson('GET', '/internal/allowed-users');
      if (r.status === 200 && Array.isArray(r.data?.users) && r.data.users.length > 0) {
        allowedUsers.clear();
        for (const u of r.data.users) {
          if (typeof u === 'string' && /^[1-9][0-9]{0,18}$/.test(u)) allowedUsers.add(u);
        }
      }
    } catch {}
  }

  function resolveAppOwner(req) {
    const fromCookie = verifyAppCookie(req);
    if (fromCookie) return fromCookie;
    const devId = req.headers['x-amadeus-device'];
    const auth = req.headers.authorization || '';
    if (typeof devId === 'string' && auth) {
      const d = devices.get(devId);
      if (d?.binding && d.fullWorkspace && timingSafeEqual(d.hash, digest(auth))) {
        return d.owner;
      }
    }
    return null;
  }

  function proxyToChatApi(req, res, owner, overridePath = null, { pageUser = null } = {}) {
    if (!chatApiKey) {
      res.writeHead(503, {'Content-Type':'application/json'}).end(JSON.stringify({error:'Chat API not configured'}));
      return;
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const kl = k.toLowerCase();
      if (['host', 'connection', 'x-amadeus-owner', 'x-amadeus-page-user', 'x-amadeus-internal-key', 'cookie'].includes(kl)) continue;
      headers[kl] = v;
    }
    headers['x-amadeus-internal-key'] = chatApiKey;
    if (owner) headers['x-amadeus-owner'] = owner;

    if (pageUser) headers['x-amadeus-page-user'] = pageUser;
    const targetPath = overridePath || req.url;
    const isSse = targetPath?.startsWith('/app/api/events') || targetPath === '/app/node/v4/connect';
    if (isSse) {
      req.setTimeout(0);
      res.setTimeout(0);
    }

    const method = String(req.method || 'GET').toUpperCase();
    const isNoBody = method === 'GET' || method === 'HEAD';
    const rawLen = req.headers['content-length'];
    const declaredLen = rawLen !== undefined ? Number(rawLen) : NaN;
    const canBufferForRetry = !isSse && (isNoBody || (Number.isFinite(declaredLen) && declaredLen >= 0 && declaredLen <= MAX_PROXY_RETRY_BODY));

    if (!canBufferForRetry) {
      const upstream = http.request(
        { hostname: '127.0.0.1', port: chatApiPort, path: targetPath, method: req.method, headers },
        (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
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
          res.writeHead(upRes.statusCode || 502, upRes.headers);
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

  const publicApi = http.createServer({requestTimeout: 0, headersTimeout: 10000}, async (req, res) => {
    const rawUrl = req.url || '/';
    const urlPath = rawUrl.split('?')[0];
    const queryStr = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?')) : '';
    const host = String(req.headers.host || '').toLowerCase().split(':')[0];
    const origin = new URL(process.env.AMADEUS_PUBLIC_URL || 'https://amadeus.master-ferrari.com');
    const isAdminHost = process.env.AMADEUS_PUBLIC_URL ? host === process.env.AMADEUS_ADMIN_HOST : host.startsWith('kurisu-admin.');

    if (!isAdminHost && req.method === 'POST' && ['/app/node/v4/pair', '/app/node/v4/connect', '/app/node/v4/data'].includes(rawUrl)) {
      return proxyToChatApi(req, res, null);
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

        if (mappedPath === '/admin/auth/login-token' && req.method === 'POST') {
          const data = await body(req);
          const r = await callChatApiJson('POST', '/admin/auth/login-token', data);
          const headers = {'Content-Type':'application/json','Cache-Control':'no-store'};
          if (r.status === 200 && r.data?.ok && r.data?.owner) {
            headers['Set-Cookie'] = makeAdminCookieHeader(r.data.owner, req);
          }
          res.writeHead(r.status, headers).end(JSON.stringify(r.data));
          return;
        }
        if (mappedPath === '/admin/auth/request-code' && req.method === 'POST') {
          const data = await body(req);
          const r = await callChatApiJson('POST', '/admin/auth/request-code', data);
          res.writeHead(r.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(r.data));
          return;
        }
        if (mappedPath === '/admin/auth/request-access' && req.method === 'POST') {
          const data = await body(req);
          const r = await callChatApiJson('POST', '/admin/auth/request-access', data);
          res.writeHead(r.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(r.data));
          return;
        }
        if (mappedPath === '/admin/auth/verify-code' && req.method === 'POST') {
          const data = await body(req);
          const r = await callChatApiJson('POST', '/admin/auth/verify-code', data);
          const headers = {'Content-Type':'application/json','Cache-Control':'no-store'};
          if (r.status === 200 && r.data?.ok && r.data?.owner) {
            if (allowedUsers && !allowedUsers.has(String(r.data.owner))) {
              await syncAllowedUsersFromChatApi();
            }
            headers['Set-Cookie'] = makeAdminCookieHeader(r.data.owner, req);
          }
          res.writeHead(r.status, headers).end(JSON.stringify(r.data));
          return;
        }
        if (mappedPath === '/admin/auth/login-invite' && req.method === 'POST') {
          const data = await body(req);
          const owner = verifyInviteOwner(data.invite);
          if (!owner) fail(403, 'Неверный инвайт');
          const chk = await callChatApiJson('GET', '/admin/api/check', null, owner);
          if (chk.status !== 200 || !chk.data?.admin) fail(403, 'Доступ только для администраторов');
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': makeAdminCookieHeader(owner, req),
          }).end(JSON.stringify({ ok: true, owner }));
          return;
        }
        if (mappedPath === '/admin/auth/logout' && req.method === 'POST') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': `amadeus_admin=; Path=/; HttpOnly${adminCookieSecureAttr(req)}; SameSite=Lax; Max-Age=0`,
          }).end(JSON.stringify({ ok: true }));
          return;
        }
        if (mappedPath.startsWith('/admin/api/')) {
          const owner = verifyAdminCookie(req);
          if (!owner) fail(401, 'Требуется вход администратора');
          const isMutation = req.method === 'POST' && mappedPath.startsWith('/admin/api/users/');
          if (isMutation) {
            const data = await body(req);
            const r = await callChatApiJson('POST', mappedPath, data, owner);
            if (r.status === 200) await syncAllowedUsersFromChatApi();
            res.writeHead(r.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(r.data));
            return;
          }
          proxyToChatApi(req, res, owner, mappedPath + queryStr);
          return;
        }
        if (
          req.method === 'GET' &&
          (
            /^\/app\/framemono\/[A-Za-z0-9._-]+\.js$/.test(mappedPath) ||
            /^\/app\/framemono\/fonts\/[A-Za-z0-9._-]+\.(?:ttf|woff2)$/.test(mappedPath) ||
            [
              '/admin',
              '/admin/',
              '/admin/admin.js',
              '/admin/styles.css',
              '/app/styles.css',
              '/app/modules/constants.js',
              '/app/framemono/style.css',
            ].includes(mappedPath)
          )
        ) {
          proxyToChatApi(req, res, null, mappedPath + queryStr);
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
          const data = await body(req);
          const owner = verifyInviteOwner(data.invite);
          if (!owner) fail(403, 'Invalid or unauthorized invitation');
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': makeAppCookieHeader(owner),
          }).end(JSON.stringify({ ok: true, owner }));
          return;
        }
        if (urlPath === '/app/logout' && req.method === 'POST') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': [
              'amadeus_app=; Path=/app; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
              'amadeus_controller=; Path=/app/api/console; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
              'amadeus_admin=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
              clearPageCookieHeader(),
            ],
          }).end(JSON.stringify({ ok: true }));
          return;
        }
        if (urlPath === '/app/page-sso' && req.method === 'GET') {
          const parsedUrl = new URL(req.url, origin);
          const nextPath = String(parsedUrl.searchParams.get('next') || '').trim();
          const safeNext = /^\/[a-zA-Z0-9_]{3,32}\/[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/.test(nextPath)
            ? nextPath
            : '/app/';
          const owner = verifyAppCookie(req);
          if (owner) {
            res.writeHead(302, {
              Location: safeNext,
              'Cache-Control': 'no-store',
              'Set-Cookie': makePageCookieHeader(owner),
            }).end();
          } else {
            res.writeHead(302, {
              Location: safeNext === '/app/' ? '/app/' : `${safeNext}?login=1`,
              'Cache-Control': 'no-store',
            }).end();
          }
          return;
        }
        if (urlPath === '/app/auth/request-code' && req.method === 'POST') {
          const data = await body(req);
          const r = await callChatApiJson('POST', '/app/auth/request-code', { target: data.target });
          res.writeHead(r.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(r.data));
          return;
        }
        if (urlPath === '/app/auth/request-access' && req.method === 'POST') {
          const data = await body(req);
          const r = await callChatApiJson('POST', '/app/auth/request-access', data);
          res.writeHead(r.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(r.data));
          return;
        }
        if (urlPath === '/app/login-code' && req.method === 'POST') {
          const data = await body(req);
          const r = await callChatApiJson('POST', '/internal/login-code/redeem', { code: data.code });
          if (r.status !== 200 || !r.data?.ok || !r.data?.owner) {
            res.writeHead(r.status || 403, {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-store',
            }).end(JSON.stringify(r.data?.error ? r.data : { error: 'Неверный код' }));
            return;
          }
          const owner = String(r.data.owner);
          if (allowedUsers && !allowedUsers.has(owner)) {
            await syncAllowedUsersFromChatApi();
          }
          if (allowedUsers && !allowedUsers.has(owner)) {
            fail(403, 'Нет доступа к Amadeus');
          }
          const topic = Number.isInteger(Number(r.data.topic)) && Number(r.data.topic) >= 0 ? String(Number(r.data.topic)) : '0';
          const invite = `${owner}.${topic}.${signInvite(owner, topic)}`;
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': makeAppCookieHeader(owner),
          }).end(JSON.stringify({ ok: true, owner, invite }));
          return;
        }
        if (urlPath === '/app/device/file-claim' && req.method === 'POST') {
          const data = await body(req);
          const d = devices.get(data.device);
          if (!d?.binding || !d.mounted || !d.tunnel || d.tunnel.destroyed ||
              !timingSafeEqual(d.hash, digest(req.headers.authorization || '')) ||
              !fileAuth.consume(data.permit, d.owner, d.id, data.target)) fail(403, 'нет разрешения');
          res.writeHead(200, {'Content-Type':'application/json','Cache-Control':'no-store'}).end('{"ok":true}');
          return;
        }
        if (urlPath === '/app/api/owner-files') {
          const owner = verifyAppCookie(req);
          if (!owner) fail(401, 'требуется вход');
          if (req.method !== 'POST' || req.headers['content-type']?.split(';')[0].trim() !== 'application/json' ||
              req.headers['sec-fetch-site'] === 'cross-site') fail(403, 'доступ запрещён');
          const { device, op, path: filePath, offset = 0 } = await body(req);
          if (!['list','read'].includes(op) || typeof filePath !== 'string' || !filePath ||
              Buffer.byteLength(filePath) > 8192 || !Number.isSafeInteger(offset) || offset < 0) fail(400, 'неверный запрос');
          const d = devices.get(device);
          if (!d?.binding || d.owner !== owner || !d.mounted || !d.tunnel || d.tunnel.destroyed) fail(404, 'пк не подключён');
          const target = JSON.stringify({ op, path: filePath, offset });
          const permit = fileAuth.issue(owner, device, target);
          try {
            const result = await callChatApiJson('POST', urlPath, { device, target, permit }, owner);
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
          if (!d?.binding || !(d.fullWorkspace || d.consoleOnly) || !timingSafeEqual(d.hash, digest(auth))) {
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
          if (!d?.binding || !d.fullWorkspace || !timingSafeEqual(d.hash, digest(auth))) {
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
          if (!d?.binding || !d.fullWorkspace || !timingSafeEqual(d.hash, digest(auth))) {
            fail(403, 'Device disconnected');
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': makeAppCookieHeader(d.owner),
          }).end(JSON.stringify({ ok: true, owner: d.owner }));
          return;
        }
        if (req.method === 'GET' && urlPath.startsWith('/app/clients/')) {
          const owner = resolveAppOwner(req);
          if (!owner) {
            const accept = String(req.headers.accept || '');
            if (accept.includes('text/html') || urlPath.endsWith('/') || !/\.[a-z0-9]+$/i.test(urlPath)) {
              res.writeHead(302, { Location: '/app/', 'Cache-Control': 'no-store' }).end();
              return;
            }
            fail(401, 'Authentication required');
          }
          proxyToChatApi(req, res, owner);
          return;
        }
        if (urlPath.startsWith('/app/api/')) {
          const owner = urlPath.startsWith('/app/api/console/') ? verifyAppCookie(req) : resolveAppOwner(req);
          if (!owner) fail(401, 'Authentication required');
          if (urlPath.startsWith('/app/api/console/') && req.method === 'POST') {
            if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(415, 'требуется json');
            if (urlPath === '/app/api/console/open') {
              const { device, target } = await body(req);
              const d = devices.get(device);
              if (!d?.binding || d.owner !== owner || !d.tunnel || d.tunnel.destroyed || !d.mounted) fail(404, 'пк не подключён');
              if (!['home','project'].includes(target) || (target === 'project' && !d.fullWorkspace)) fail(400, 'неверная среда');
              const permit = consoleAuth.issue(owner, device, target);
              let result;
              try { result = await callChatApiJson('POST', urlPath, { device, target, permit }, owner); }
              catch (err) { consoleAuth.discard(permit); throw err; }
              if (result.status !== 200) consoleAuth.discard(permit);
              res.writeHead(result.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(result.data));
              return;
            }
          }
          proxyToChatApi(req, res, owner);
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
          proxyToChatApi(req, res, null);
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
    if (host === origin.hostname && ['GET', 'HEAD'].includes(req.method) &&
        /^\/snapshots\/[a-zA-Z0-9_-]{1,64}(?:\/(?:data|media\/[a-zA-Z0-9_-]{1,32}))?\/?$/.test(urlPath)) {
      return proxyToChatApi(req, res, null, urlPath + queryStr);
    }

    // Amadeus Web Pages auth endpoints (separate amadeus_page cookie; never touches amadeus_app)
    if (host === origin.hostname && req.method === 'POST' && urlPath.startsWith('/_page-api/auth/')) {
      try {
        if (urlPath === '/_page-api/auth/request-code') {
          const data = await body(req);
          const r = await callChatApiJson('POST', '/app/auth/request-code', { target: data.target });
          res.writeHead(r.status, {'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(r.data));
          return;
        }
        if (urlPath === '/_page-api/auth/verify-code') {
          const data = await body(req);
          const r = await callChatApiJson('POST', '/internal/login-code/redeem', { code: data.code });
          if (r.status !== 200 || !r.data?.ok || !r.data?.owner) {
            res.writeHead(r.status || 403, {'Content-Type':'application/json','Cache-Control':'no-store'})
              .end(JSON.stringify(r.data?.error ? r.data : { error: 'Неверный код' }));
            return;
          }
          const pageOwner = String(r.data.owner);
          if (allowedUsers && !allowedUsers.has(pageOwner)) {
            await syncAllowedUsersFromChatApi();
          }
          if (allowedUsers && !allowedUsers.has(pageOwner)) {
            fail(403, 'Нет доступа к Amadeus');
          }
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': makePageCookieHeader(pageOwner),
          }).end(JSON.stringify({ ok: true, owner: pageOwner }));
          return;
        }
        if (urlPath === '/_page-api/auth/logout') {
          res.writeHead(200, {
            'Content-Type': 'application/json',
            'Cache-Control': 'no-store',
            'Set-Cookie': clearPageCookieHeader(),
          }).end(JSON.stringify({ ok: true }));
          return;
        }
        fail(404, 'Unknown page auth route');
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(error.status || 500, {'Content-Type':'application/json','Cache-Control':'no-store'})
            .end(JSON.stringify({ error: error.status ? error.message : 'Page auth error' }));
        }
      }
      return;
    }

    // Amadeus Web Pages SDK assets, sandboxed frame, runtime API, and /<username>/<pagename>
    if (host === origin.hostname) {
      if (['GET', 'HEAD'].includes(req.method) && (urlPath === '/_page-sdk/bridge.js' || urlPath === '/_page-sdk/shell.js')) {
        return proxyToChatApi(req, res, null, urlPath);
      }
      if (['GET', 'HEAD'].includes(req.method) && /^\/_page-frame\/[a-z0-9]{8,32}$/.test(urlPath)) {
        return proxyToChatApi(req, res, null, urlPath, { pageUser: verifyPageCookie(req) });
      }
      if (['GET', 'POST'].includes(req.method) && /^\/_page-api\/[a-z0-9]{8,32}\/(?:me|sql|batch|usage|rpc|sync)$/.test(urlPath)) {
        return proxyToChatApi(req, res, null, urlPath, { pageUser: verifyPageCookie(req) });
      }
      if (['GET', 'HEAD'].includes(req.method) &&
          /^\/[a-zA-Z0-9_]{3,32}\/[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?\/?$/.test(urlPath) &&
          !/^\/(?:app|admin|internal|api|auth|health|device|enroll|assets|web-assets|snapshots|dist|downloads|static|help|cdn-cgi|console|plugins|_page-api|_page-sdk|_page-frame)\//.test(urlPath.toLowerCase())) {
        return proxyToChatApi(req, res, null, urlPath, { pageUser: verifyPageCookie(req) });
      }
    }


    // Legacy & active device API routes (100% backward compatible)
    try {
      if (req.method !== 'POST') fail(405, 'Use POST');
      expire();
      const data = await body(req);
      const auth = req.headers.authorization || '';
      let result;
      if (req.url === '/device/pair') {
        if (typeof data.invite !== 'string' || !Array.isArray(data.shares)) fail(400, 'Invalid workspace');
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
        if (!d?.binding || !(d.fullWorkspace || d.consoleOnly) || !timingSafeEqual(d.hash, digest(auth))) fail(403, 'Device disconnected');
        if (req.url === '/device/close') { sessions.remove(d); result = {ok: true}; }
        else if (req.url === '/device/console-claim') {
          result = claimConsoleGrant(auth, data);
        } else if (req.url === '/device/mcps') {
          d.mcps = sanitizeMcps(data.mcps);
          d.savedAt = 0;
          sessions.heartbeat(d);
          result = {ok: true, count: d.mcps.length};
        } else if (req.url === '/device/shares') {
          if (!d.fullWorkspace) fail(403, 'Device disconnected');
          d.shares = sanitizeShares(data.shares, true);
          d.multiShare = true;
          d.savedAt = 0;
          sessions.heartbeat(d);
          result = {ok: true, count: d.shares.length, shares: d.shares};
        } else if (req.url === '/device/workspace-heartbeat') {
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
    expire();
    const d=devices.get(req.headers['x-amadeus-device']);
    if(req.url!=='/device/next'||req.method!=='GET'||!d?.binding||!(d.fullWorkspace||d.consoleOnly)||d.tunnel||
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
  if(!allowed.size)throw new Error('KURISU_TELEGRAM_USERS must list at least one authorized Telegram ID');
  const {control,publicApi,syncAllowedUsersFromChatApi}=createRelay({adminKey:process.env.KURISU_CONTROL_KEY,dataDir,rules,allowedUsers:allowed,chatApiKey});
  publicApi.listen(24781,process.env.AMADEUS_RELAY_HOST || '127.0.0.1'); control.listen(24782,'127.0.0.1');
  if (chatApiKey) {
    setTimeout(() => syncAllowedUsersFromChatApi(), 1500).unref();
    setInterval(() => syncAllowedUsersFromChatApi(), 10000).unref();
  }
  if(rules){
    let busy=false;
    setInterval(async()=>{if(busy)return;busy=true;try{await rules.tick();}finally{busy=false;}},10000).unref();
  }
}
