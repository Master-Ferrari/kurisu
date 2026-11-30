import http from 'node:http';
import { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRules } from './rules.mjs';
import { createEnrollment } from './enrollment.mjs';
import { deviceSessions } from './device-sessions.mjs';
import { readFileSync } from 'node:fs';

const digest = value => createHash('sha256').update(value).digest();
const fail = (status, message) => { throw Object.assign(new Error(message), {status}); };
const uid = value => {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value)) fail(400, 'Invalid Telegram user');
  return value;
};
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

export function createRelay({adminKey, dataDir, clock = Date.now, rules, allowedUsers, chatApiKey = '', chatApiPort = 24785}) {
  if (typeof adminKey !== 'string' || adminKey.length < 32) throw new Error('A private control key of at least 32 characters is required');
  const sessions=deviceSessions(dataDir,clock,allowedUsers),{devices}=sessions;
  const enrollment=createEnrollment({adminKey,dataDir,clock,allowedUsers,sessions});

  const signInvite = (owner, topic) =>
    createHmac('sha256', adminKey).update(`kurisu-invite-v1/${owner}/${topic}`).digest('base64url');
  const signAppCookie = (owner, expSec) =>
    createHmac('sha256', adminKey).update(`amadeus-app-v1/${owner}/${expSec}`).digest('base64url');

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

  function makeAppCookieHeader(owner) {
    const expSec = Math.floor(clock() / 1000) + 30 * 24 * 3600;
    const sig = signAppCookie(owner, expSec);
    return `amadeus_app=${owner}.${expSec}.${sig}; Path=/app; HttpOnly; Secure; SameSite=Strict; Max-Age=${30 * 24 * 3600}`;
  }

  function verifyAppCookie(req) {
    const raw = parseCookies(req.headers.cookie).amadeus_app;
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

  function proxyToChatApi(req, res, owner) {
    if (!chatApiKey) {
      res.writeHead(503, {'Content-Type':'application/json'}).end(JSON.stringify({error:'Chat API not configured'}));
      return;
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const kl = k.toLowerCase();
      if (['host', 'connection', 'x-amadeus-owner', 'x-amadeus-internal-key', 'cookie'].includes(kl)) continue;
      headers[kl] = v;
    }
    headers['x-amadeus-internal-key'] = chatApiKey;
    if (owner) headers['x-amadeus-owner'] = owner;

    const isSse = req.url?.startsWith('/app/api/events');
    if (isSse) {
      req.setTimeout(0);
      res.setTimeout(0);
    }

    const upstream = http.request(
      { hostname: '127.0.0.1', port: chatApiPort, path: req.url, method: req.method, headers },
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
      return {devices:visible.map(d=>({id:d.id,mode:'sshfs-powershell',shares:d.shares}))};
    }
    fail(404,'Unknown endpoint');
  });

  const publicApi = http.createServer({requestTimeout: 0, headersTimeout: 10000}, async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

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
        if (urlPath.startsWith('/app/api/')) {
          const owner = resolveAppOwner(req);
          if (!owner) fail(401, 'Authentication required');
          proxyToChatApi(req, res, owner);
          return;
        }
        if (
          req.method === 'GET' &&
          [
            '/app',
            '/app/',
            '/app/styles.css',
            '/app/app.js',
            '/app/kas1.js',
            '/app/midi.js',
            '/app/framemono/index.js',
            '/app/framemono/grid.js',
            '/app/framemono/font-coverage.js',
            '/app/framemono/style.css',
            '/app/framemono/fonts/PTMono-Regular.ttf',
            '/app/assets/kurisu.kasc',
            '/app/assets/hacking-to-the-gate.mid',
          ].includes(urlPath)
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

    // Legacy & active device API routes (100% backward compatible)
    try {
      if (req.method !== 'POST') fail(405, 'Use POST');
      expire();
      const data = await body(req);
      const auth = req.headers.authorization || '';
      let result;
      if (req.url === '/device/pair') {
        if (data.mode !== 'sshfs-powershell' || typeof data.invite !== 'string' || data.shares?.length !== 1)
          fail(400, 'Open the current Amadeus client');
        const {id, name, write} = data.shares[0];
        if (id !== 'folder1' || write !== true || typeof name !== 'string' || !name || name.length > 255 ||
           /[\\/\p{Cc}\p{Cf}]/u.test(name)) fail(400, 'Invalid workspace');
        const session = enrollment.pair(data, [{id, name, write}]);
        if (session.device) {
          session.hostKey = readFileSync('/opt/kurisu-connect/workspace_host.pub', 'utf8').trim();
          await audit(session.user, {action: 'ssh-enrollment', device: session.device});
        }
        result = session;
      } else {
        const d = devices.get(data.device);
        if (!d?.binding || !d.fullWorkspace || !timingSafeEqual(d.hash, digest(auth))) fail(403, 'Device disconnected');
        if (req.url === '/device/close') { sessions.remove(d); result = {ok: true}; }
        else if (req.url === '/device/workspace-heartbeat') {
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
    if(req.url!=='/device/next'||req.method!=='GET'||!d?.binding||!d.fullWorkspace||d.tunnel||
      req.headers['sec-websocket-version']!=='13'||typeof req.headers['sec-websocket-key']!=='string'||
      !timingSafeEqual(d.hash,digest(req.headers.authorization||''))||
      req.headers.upgrade?.toLowerCase()!=='websocket'){socket.destroy();return;}
    d.tunnel=socket;d.mounted=false;
    const headers={};
    for(const name of ['sec-websocket-key','sec-websocket-version','authorization','x-amadeus-device'])
      headers[name]=req.headers[name];
    const proxy=http.request({hostname:'127.0.0.1',port:24784,path:'/device/next',
      headers:{...headers,connection:'Upgrade',upgrade:'websocket'}});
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
  return {control,publicApi};
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const dataDir=path.resolve(process.env.KURISU_DATA || 'relay-data');
  const bot=process.env.KURISU_REMINDER_BOT_TOKEN;
  const allowed=new Set((process.env.KURISU_TELEGRAM_USERS||'').split(',').map(v=>v.trim()).filter(v=>/^[1-9][0-9]{0,18}$/.test(v)));
  let chatApiKey = '';
  if (process.env.CREDENTIALS_DIRECTORY) {
    try { chatApiKey = readFileSync(path.join(process.env.CREDENTIALS_DIRECTORY, 'chat_api_key'), 'utf8').trim(); } catch {}
  }
  const rules=bot&&allowed.size?createRules(dataDir,{allowed,async send(user,text){
    const resp=await fetch('https://api.telegram.org/bot'+bot+'/sendMessage',{method:'POST',redirect:'error',
      headers:{'content-type':'application/json'},body:JSON.stringify({chat_id:user,text}),signal:AbortSignal.timeout(8000)});
    if(!resp.ok||!(await resp.json()).ok)throw Error('Delivery failed');
  }}):undefined;
  if(!allowed.size)throw new Error('KURISU_TELEGRAM_USERS must list at least one authorized Telegram ID');
  const {control,publicApi}=createRelay({adminKey:process.env.KURISU_CONTROL_KEY,dataDir,rules,allowedUsers:allowed,chatApiKey});
  publicApi.listen(24781,'127.0.0.1'); control.listen(24782,'127.0.0.1');
  if(rules){
    let busy=false;
    setInterval(async()=>{if(busy)return;busy=true;try{await rules.tick();}finally{busy=false;}},10000).unref();
  }
}
