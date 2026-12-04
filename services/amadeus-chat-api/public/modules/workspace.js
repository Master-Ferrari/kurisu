function deviceLabel(device) {
  return String(device?.deviceLabel || device?.label || '').trim().toLowerCase();
}

export function findWorkspaceDevice(workspace, devices) {
  if (!workspace || workspace.mode !== 'pc') return null;
  if (workspace.bindingId) return devices.find(d => d.bindingId === workspace.bindingId) || null;
  if (workspace.deviceId) {
    const byId = devices.find(d => d.deviceId === workspace.deviceId);
    if (byId) return byId;
  }
  const label = deviceLabel(workspace);
  if (!label) return null;
  const matches = devices.filter(d => deviceLabel(d) === label);
  return matches.length === 1 ? matches[0] : null;
}

// The relay lists pairings in enrollment order, including PCs that are offline.
export function numberDevices(devices, pairedDevices) {
  const ids = new Set(pairedDevices.map(p => p.id));
  for (const id of devices.map(d => d.bindingId).sort()) ids.add(id);
  const numbers = new Map([...ids].map((id, i) => [id, i + 1]));
  return devices.map(d => ({ ...d, number: numbers.get(d.bindingId) }))
    .sort((a, b) => a.number - b.number);
}

export function pcDisplayName(ref, devices = [], fallback = 'пк') {
  const device = ref?.number ? ref : findWorkspaceDevice({ ...ref, mode: 'pc' }, devices);
  const name = device?.label || ref?.deviceLabel || ref?.label || fallback;
  return device?.number ? `пк${device.number}·${name}` : name;
}

// All token glyphs occupy one grid cell. Leave room for the count of hidden PCs.
export function connectionTokens(connected, devices, width) {
  const token = (name, online) => ({ text: (online == null ? '?' : online ? '●' : '○') + name, online });
  const client = token('клиент', connected);
  if (width < client.text.length) return [];
  const tokens = [client];
  let remaining = width - client.text.length;
  for (const [i, device] of devices.entries()) {
    const pc = token('пк' + device.number, connected ? device.online : null);
    const after = devices.length - i - 1;
    const reserve = after ? 2 + String(after).length : 0;
    if (1 + pc.text.length + reserve > remaining) {
      const more = '+' + (after + 1);
      if (more.length + 1 <= remaining) tokens.push({ text: more, online: null });
      break;
    }
    tokens.push(pc);
    remaining -= 1 + pc.text.length;
  }
  return tokens;
}

export const normRel = (r) => {
  const cleaned = String(r || '.').trim().replace(/^\/+|\/+$/g, '');
  return !cleaned || cleaned === '.' ? '.' : cleaned;
};
const normLocalPath = (p) => {
  const s = String(p || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return /^[a-zA-Z]:/.test(s) ? s.toLowerCase() : s;
};

export const sameWorkspace = (a, b) => {
  const ma = a?.mode || 'none';
  const mb = b?.mode || 'none';
  if (ma !== mb) return false;
  if (ma === 'none' || ma === 'host') return true;
  if (ma === 'vm') {
    const absA = String(a.absPath || '').trim().replace(/\/+$/, '');
    const absB = String(b.absPath || '').trim().replace(/\/+$/, '');
    if (absA && absB) return absA === absB;
    const rA = String(a.rootId || '').trim();
    const rB = String(b.rootId || '').trim();
    const sameRoot = !rA || !rB || rA === rB;
    return sameRoot && normRel(a.relPath) === normRel(b.relPath);
  }
  if (ma === 'pc') {
    if (a.bindingId && b.bindingId) {
      if (a.bindingId !== b.bindingId) return false;
    } else if (a.deviceId && b.deviceId) {
      if (a.deviceId !== b.deviceId) return false;
    } else if (a.bindingId || b.bindingId || a.deviceId || b.deviceId || deviceLabel(a) !== deviceLabel(b)) {
      return false;
    }
    const pA = normLocalPath(a.localPath);
    const pB = normLocalPath(b.localPath);
    if (pA && pB) return pA === pB;
    return pA === pB && String(a.name || '').trim() === String(b.name || '').trim();
  }
  return false;
};
