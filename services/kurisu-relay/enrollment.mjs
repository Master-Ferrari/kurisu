import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const reject = (status, message) => {
  throw Object.assign(Error(message), { status });
};
const validTopic = (n) => Number.isSafeInteger(n) && n >= 0;
const hash = (value) => createHash('sha256').update(value).digest('hex');

export function createEnrollment({ adminKey, dataDir, clock, allowedUsers, sessions }) {
  const pending = new Map();
  const sign = (owner, topic) =>
    createHmac('sha256', adminKey).update('kurisu-invite-v1/' + owner + '/' + topic).digest('base64url');
  function records(owner) {
    try {
      return JSON.parse(readFileSync(path.join(dataDir, owner, 'bindings.json'), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  }
  function save(owner, rows) {
    const dir = path.join(dataDir, owner);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = path.join(dir, randomUUID() + '.tmp');
    writeFileSync(tmp, JSON.stringify(rows), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path.join(dir, 'bindings.json'));
  }
  function expire() {
    for (const [id, r] of pending) if (r.until <= clock() || r.seen + 30000 <= clock()) pending.delete(id);
  }
  function disconnect(owner, binding) {
    for (const d of sessions.devices.values()) if (d.owner === owner && d.binding === binding) sessions.remove(d);
  }
  function control(action, owner, data) {
    expire();
    if (action === 'invite') {
      if (!validTopic(data.topic)) reject(400, 'Invalid topic');
      return { invite: [owner, data.topic, sign(owner, data.topic)].join('.') };
    }
    if (action === 'bindings') return { bindings: records(owner).map(({ id, label }) => ({ id, label })) };
    if (action === 'unpair') {
      const rows = records(owner);
      const binding = rows.find((r) => r.id === data.id);
      if (!binding) reject(404, 'Unknown binding');
      disconnect(owner, binding.id);
      save(owner, rows.filter((r) => r !== binding));
      for (const [id, r] of pending) if (r.owner === owner && r.key === binding.key) pending.delete(id);
      return { ok: true };
    }
    if (action === 'pending') {
      return {
        requests: [...pending.values()]
          .filter((r) => r.owner === owner && !r.sent && r.state === 'waiting')
          .map(({ id, topic, label, shares, match }) => ({ id, topic, label, shares, match })),
      };
    }
    const r = pending.get(data.id);
    if (!r || r.owner !== owner || r.topic !== data.topic) reject(404, 'Unknown request');
    if (action === 'sent') {
      r.sent = true;
      return { ok: true };
    }
    if (r.state !== 'waiting') reject(409, 'Request already answered');
    if (action === 'deny') {
      r.state = 'denied';
      return { ok: true };
    }
    if (action !== 'approve') reject(400, 'Unknown action');
    const rows = records(owner);
    let binding = rows.find((b) => b.key === r.key);
    if (!binding) {
      if (rows.length >= 64) reject(429, 'Device limit');
      binding = { id: randomUUID(), key: r.key, label: r.label };
      save(owner, [...rows, binding]);
    }
    r.state = 'approved';
    r.previous = sessions.generation(owner);
    for (const [id, old] of pending) if (old !== r && old.owner === owner && old.state === 'approved') pending.delete(id);
    return { ok: true, binding: binding.id };
  }
  function pair(data, shares, mcps = [], multiShare = false) {
    expire();
    const match = /^([1-9][0-9]{0,18})\.(0|[1-9][0-9]{0,15})\.([\w-]{43})$/.exec(data.invite);
    if (!match) reject(403, 'Invalid invitation');
    const [, owner, topicString, mac] = match;
    const topic = Number(topicString);
    if (
      !validTopic(topic) ||
      (allowedUsers && !allowedUsers.has(owner)) ||
      !timingSafeEqual(Buffer.from(mac), Buffer.from(sign(owner, topic)))
    ) {
      reject(403, 'Invalid invitation');
    }
    if (
      typeof data.key !== 'string' ||
      !/^([a-f0-9]{64})$/.test(data.key) ||
      typeof data.label !== 'string' ||
      !data.label.length ||
      data.label.length > 100 ||
      /[\p{Cc}\p{Cf}]/u.test(data.label)
    ) {
      reject(400, 'Invalid device');
    }
    const key = hash(data.key);
    let request;
    if (data.request !== undefined) {
      request = pending.get(data.request);
      if (
        !request ||
        request.owner !== owner ||
        request.key !== key ||
        request.topic !== topic ||
        request.label !== data.label ||
        JSON.stringify(shares) !== JSON.stringify(request.shares)
      ) {
        reject(404, 'Expired request');
      }
      if (request.state === 'denied') reject(403, 'Declined');
      if (request.state === 'approved' && request.previous !== sessions.generation(owner)) reject(404, 'Superseded request');
    }
    const rows = records(owner);
    const binding = rows.find((b) => b.key === key);
    if (binding && (!request || request.state === 'approved')) {
      if (request) pending.delete(request.id);
      if (data.label && binding.label !== data.label) {
        binding.label = data.label;
        try {
          save(owner, rows);
        } catch {}
      }
      const id = randomUUID();
      const token = randomBytes(24).toString('base64url');
      sessions.activate({
        id,
        owner,
        binding: binding.id,
        label: binding.label || data.label,
        shares,
        mcps: Array.isArray(mcps) ? mcps : [],
        fullWorkspace: data.mode === 'sshfs-powershell',
        consoleOnly: data.mode === 'console-only',
        multiShare: Boolean(multiShare),
        seen: clock(),
        hash: Buffer.from(hash('Bearer ' + token), 'hex'),
      });
      return { device: id, binding: binding.id, user: owner, token };
    }
    if (!binding && data.knownOnly === true) reject(403, 'Device is not paired');
    if (!request) {
      const active = [...pending.values()].filter((r) => r.owner === owner);
      if (active.length >= 8) reject(429, 'Too many enrollment requests');
      request = {
        id: randomUUID(),
        owner,
        topic,
        key,
        label: data.label,
        shares,
        match: randomBytes(3).toString('hex').toUpperCase(),
        until: clock() + 180000,
        state: 'waiting',
        sent: false,
      };
      pending.set(request.id, request);
    }
    request.seen = clock();
    return { request: request.id, match: request.match };
  }
  return { control, pair };
}
