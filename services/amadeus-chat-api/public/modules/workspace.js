function deviceLabel(device) {
  return String(device?.deviceLabel || device?.label || '').trim().toLowerCase();
}

export function findWorkspaceDevice(workspace, devices) {
  if (!workspace || workspace.mode !== 'pc') return null;
  if (workspace.bindingId) return devices.find(d => d.bindingId === workspace.bindingId) || null;
  if (workspace.deviceId) return devices.find(d => d.deviceId === workspace.deviceId) || null;
  const matches = devices.filter(d => deviceLabel(d) === deviceLabel(workspace));
  return matches.length === 1 ? matches[0] : null;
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
  if (ma === 'none') return true;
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
