import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Multi-device live sessions per owner (one active tunnel per paired device binding,
// allowing multiple PCs/devices of the same user to stay mounted simultaneously).
export function deviceSessions(dataDir, clock, allowedUsers) {
  const devices = new Map();
  const generations = new Map();
  const sessionsFile = (owner) => path.join(dataDir, owner, 'sessions.json');
  const legacyFile = (owner) => path.join(dataDir, owner, 'current-session.json');

  function serializeDevice(d) {
    const { id, owner, binding, label, operator, pwd, fullWorkspace, shares, seen, confirmed } = d;
    return {
      id,
      owner,
      binding,
      label: label || '',
      operator,
      pwd,
      fullWorkspace,
      consoleOnly: d.consoleOnly === true,
      multiShare: d.multiShare === true,
      shares,
      mcps: Array.isArray(d.mcps) ? d.mcps : [],
      seen,
      confirmed,
      hash: d.hash.toString('hex'),
    };
  }

  function saveOwner(owner) {
    const live = [...devices.values()].filter((x) => x.owner === owner && !x.awaitingConfirmation);
    const dest = sessionsFile(owner);
    if (!live.length) {
      rmSync(dest, { force: true });
      rmSync(legacyFile(owner), { force: true });
      return;
    }
    const tmp = dest + '.' + randomUUID() + '.tmp';
    mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify({ devices: live.map(serializeDevice) }), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, dest);
    rmSync(legacyFile(owner), { force: true });
    for (const d of live) d.savedAt = d.seen;
  }

  function activate(d) {
    // Replace only an older session for the SAME paired device binding (keep other devices of this owner online!)
    for (const [id, old] of devices) {
      if (old.owner === d.owner && ((d.binding && old.binding === d.binding) || old.id === d.id)) {
        old.tunnel?.destroy();
        devices.delete(id);
      }
    }
    devices.set(d.id, d);
    generations.set(d.owner, d.id);
    saveOwner(d.owner);
  }

  function remove(d) {
    if (devices.get(d.id) !== d) return;
    d.tunnel?.destroy();
    devices.delete(d.id);
    if (!d.awaitingConfirmation) saveOwner(d.owner);
  }

  function heartbeat(d) {
    d.seen = clock();
    if (d.awaitingConfirmation) {
      delete d.awaitingConfirmation;
      activate(d);
    }
    delete d.restoring;
    if (d.seen - (d.savedAt || 0) >= 15000) saveOwner(d.owner);
  }

  let owners;
  try {
    owners = readdirSync(dataDir);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    owners = [];
  }
  for (const owner of owners) {
    if (!/^[1-9]\d{0,18}$/.test(owner) || (allowedUsers && !allowedUsers.has(owner))) continue;
    let rows = [];
    try {
      const parsed = JSON.parse(readFileSync(sessionsFile(owner), 'utf8'));
      if (Array.isArray(parsed?.devices)) rows = parsed.devices;
    } catch {
      try {
        const legacy = JSON.parse(readFileSync(legacyFile(owner), 'utf8'));
        if (legacy && typeof legacy === 'object') rows = [legacy];
      } catch {}
    }
    for (const d of rows) {
      if (
        d?.owner !== owner ||
        typeof d.id !== 'string' ||
        !Number.isFinite(d.seen) ||
        !Array.isArray(d.shares) ||
        !/^[a-f0-9]{64}$/.test(d.hash) ||
        d.seen + 120000 <= clock()
      ) {
        continue;
      }
      devices.set(d.id, { ...d, hash: Buffer.from(d.hash, 'hex'), savedAt: d.seen, restoring: true });
      generations.set(owner, d.id);
    }
  }

  return { devices, activate, remove, heartbeat, generation: (owner) => generations.get(owner) };
}
