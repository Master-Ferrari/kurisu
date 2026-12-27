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

function pcCompactTag(ref, devices = [], fallback = 'пк') {
  const device = ref?.number ? ref : findWorkspaceDevice({ ...ref, mode: 'pc' }, devices);
  if (device?.number) return `пк${device.number}`;
  return device?.label || ref?.deviceLabel || ref?.label || fallback;
}

function wsNumber(ref, ws = null) {
  const n = Number(ws?.number ?? ref?.number);
  if (Number.isInteger(n) && n > 0) return n;
  const id = String(ws?.id || ref?.wsId || ref?.id || '').trim();
  const m = /^ws(\d+)$/i.exec(id);
  return m ? Number(m[1]) : 0;
}

export function findWorkspaceSatellite(ref, workspaces = []) {
  if (!ref || !Array.isArray(workspaces) || !workspaces.length) return null;
  const id = String(ref.wsId || ref.id || '').trim();
  if (!id) return null;
  return workspaces.find(w => w && String(w.id || w.wsId || '').trim() === id) || null;
}

export function wsDisplayName(ref, workspaces = []) {
  const ws = findWorkspaceSatellite(ref, workspaces);
  const id = String(ws?.id || ref?.wsId || ref?.id || '').trim();
  const num = wsNumber(ref, ws);
  const rawName = String(ws?.name || (ref?.label && ref.label !== id ? ref.label : '') || '').trim();
  if (num && rawName) return `ср${num}·${rawName}`;
  if (id) return id;
  if (num) return `ср${num}`;
  return rawName || 'среда';
}

function wsCompactTag(ref, workspaces = []) {
  const ws = findWorkspaceSatellite(ref, workspaces);
  const num = wsNumber(ref, ws);
  if (num) return `ср${num}`;
  return String(ws?.name || ref?.wsId || ref?.id || 'ср').trim();
}

// All token glyphs occupy one grid cell. Leave room for the count of hidden PCs/workspaces.
export function connectionTokens(connected, devices, width, workspaces = []) {
  const token = (name, online) => ({ text: (online == null ? '?' : online ? '●' : '○') + name, online });
  const client = token('клиент', connected);
  if (width < client.text.length) return [];
  const tokens = [client];
  let remaining = width - client.text.length;
  const peers = [
    ...(Array.isArray(devices) ? devices : []).map((device) =>
      token('пк' + device.number, connected ? device.online : null)
    ),
    ...(Array.isArray(workspaces) ? workspaces : []).map((ws, idx) => {
      const num = wsNumber(ws) || (idx + 1);
      return token('ср' + num, connected ? Boolean(ws.online) : null);
    }),
  ];
  for (const [i, peer] of peers.entries()) {
    const after = peers.length - i - 1;
    const reserve = after ? 2 + String(after).length : 0;
    if (1 + peer.text.length + reserve > remaining) {
      const more = '+' + (after + 1);
      if (more.length + 1 <= remaining) tokens.push({ text: more, online: null });
      break;
    }
    tokens.push(peer);
    remaining -= 1 + peer.text.length;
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

export function isSelectableWorkspaceMode(mode) {
  return mode === 'pc' || mode === 'ws';
}

export function stripLegacyWorkspaceModes(ws, devices = []) {
  const items = workspaceItems(ws).filter(x => isSelectableWorkspaceMode(x?.mode));
  return packWorkspace(items, devices);
}

export function workspaceItems(ws) {
  if (!ws || typeof ws !== 'object' || ws.mode === 'none') return [];
  if (ws.mode === 'multi' && Array.isArray(ws.items)) {
    return ws.items.filter(x => x && typeof x === 'object' && x.mode && x.mode !== 'none' && x.mode !== 'multi');
  }
  return ws.mode ? [ws] : [];
}

function samePcIdentity(a, b, devices = []) {
  if (a?.mode !== 'pc' || b?.mode !== 'pc') return false;
  const devA = devices.length ? findWorkspaceDevice(a, devices) : null;
  const devB = devices.length ? findWorkspaceDevice(b, devices) : null;
  if (devA && devB) return devA === devB;
  if (a.bindingId && b.bindingId) return a.bindingId === b.bindingId;
  if (a.deviceId && b.deviceId) return a.deviceId === b.deviceId;
  if (a.bindingId || b.bindingId || a.deviceId || b.deviceId) {
    if (devA && b.bindingId) return devA.bindingId === b.bindingId;
    if (devB && a.bindingId) return devB.bindingId === a.bindingId;
    return false;
  }
  return deviceLabel(a) !== '' && deviceLabel(a) === deviceLabel(b);
}

function matchesItemTarget(item, target, devices = []) {
  if (!item || !target) return false;
  if (typeof target === 'string') return item.mode === target;
  if (item.mode !== target.mode) return false;
  if (item.mode === 'vm' || item.mode === 'host') return true;
  if (item.mode === 'ws') {
    const idA = String(item.wsId || item.id || '').trim();
    const idB = String(target.wsId || target.id || '').trim();
    if (!idA || !idB || idA !== idB) return false;
    const hasRelA = item.relPath !== undefined && item.relPath !== null && String(item.relPath).trim() !== '';
    const hasRelB = target.relPath !== undefined && target.relPath !== null && String(target.relPath).trim() !== '';
    if (!hasRelA || !hasRelB) return true;
    return normRel(item.relPath) === normRel(target.relPath);
  }
  if (item.mode === 'pc') {
    if (!samePcIdentity(item, target, devices)) return false;
    if (item.shareId && target.shareId) return item.shareId === target.shareId;
    if (item.localPath && target.localPath) return normLocalPath(item.localPath) === normLocalPath(target.localPath);
    // A device-only reference addresses the entire group, including legacy chats.
    return !(item.shareId || item.localPath) || !(target.shareId || target.localPath);
  }
  return false;
}

export function packWorkspace(items, devices = []) {
  const dedup = [];
  for (const raw of items || []) {
    if (!raw || typeof raw !== 'object' || !raw.mode || raw.mode === 'none' || raw.mode === 'multi') continue;
    const idx = dedup.findIndex(existing => matchesItemTarget(existing, raw, devices));
    if (idx >= 0) dedup[idx] = { ...raw };
    else dedup.push({ ...raw });
  }
  if (dedup.length === 0) return { mode: 'none' };
  if (dedup.length === 1) return dedup[0];
  return { mode: 'multi', items: dedup };
}

export function findWorkspaceItem(ws, target, devices = []) {
  return workspaceItems(ws).find(item => matchesItemTarget(item, target, devices)) || null;
}

export function toggleWorkspaceItem(ws, candidate, devices = []) {
  const list = workspaceItems(ws);
  const idx = list.findIndex(item => matchesItemTarget(item, candidate, devices));
  if (idx >= 0) {
    const next = list.filter(item => !matchesItemTarget(item, candidate, devices));
    return packWorkspace(next, devices);
  }
  return packWorkspace([...list, { ...candidate }], devices);
}

export function upsertWorkspaceItem(ws, candidate, devices = []) {
  const list = workspaceItems(ws);
  const idx = list.findIndex(item => matchesItemTarget(item, candidate, devices));
  if (idx < 0) return ws;
  const next = list.map((item, i) => (i === idx ? { ...candidate } : item));
  return packWorkspace(next, devices);
}

const sameLeafWorkspace = (a, b) => {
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
  if (ma === 'ws') {
    const idA = String(a.wsId || a.id || '').trim();
    const idB = String(b.wsId || b.id || '').trim();
    if (!idA || !idB || idA !== idB) return false;
    const hasRelA = a.relPath !== undefined && a.relPath !== null && String(a.relPath).trim() !== '';
    const hasRelB = b.relPath !== undefined && b.relPath !== null && String(b.relPath).trim() !== '';
    if (!hasRelA && !hasRelB) return true;
    return normRel(a.relPath) === normRel(b.relPath);
  }
  if (ma === 'pc') {
    if (a.bindingId && b.bindingId) {
      if (a.bindingId !== b.bindingId) return false;
    } else if (a.deviceId && b.deviceId) {
      if (a.deviceId !== b.deviceId) return false;
    } else if (a.bindingId || b.bindingId || a.deviceId || b.deviceId || deviceLabel(a) !== deviceLabel(b)) {
      return false;
    }
    const sA = String(a.shareId || '').trim();
    const sB = String(b.shareId || '').trim();
    if (sA && sB && sA !== sB) return false;
    const pA = normLocalPath(a.localPath);
    const pB = normLocalPath(b.localPath);
    if (pA && pB) return pA === pB;
    return pA === pB && String(a.name || '').trim() === String(b.name || '').trim();
  }
  return false;
};

export const sameWorkspace = (a, b) => {
  const la = workspaceItems(a);
  const lb = workspaceItems(b);
  if (la.length !== lb.length) return false;
  if (la.length === 0) return true;
  if (la.length === 1) return sameLeafWorkspace(la[0], lb[0]);
  const used = new Set();
  for (const ia of la) {
    const idx = lb.findIndex((ib, j) => !used.has(j) && sameLeafWorkspace(ia, ib));
    if (idx < 0) return false;
    used.add(idx);
  }
  return true;
};

export function formatWorkspaceSummary(ws, devices = [], fallbackPc = 'пк', workspaces = []) {
  const items = workspaceItems(ws);
  if (!items.length) return 'без среды';
  const fmtOne = (item, compact) => {
    if (item.mode === 'host') return 'vm Amadeus';
    if (item.mode === 'vm') {
      const rp = normRel(item.relPath);
      return rp !== '.' ? `сервер Amadeus/${rp}` : 'сервер Amadeus/';
    }
    if (item.mode === 'ws') {
      const name = wsDisplayName(item, workspaces);
      const rp = normRel(item.relPath);
      const folder = rp !== '.' ? rp : (item.name && item.name !== name && item.name !== item.wsId ? item.name : '');
      if (compact) {
        return items.some(other => other !== item && other.mode === 'ws' && String(other.wsId || other.id || '') === String(item.wsId || item.id || ''))
          ? [name, folder].filter(Boolean).join('/')
          : (folder ? `${wsCompactTag(item, workspaces)}/${folder}` : name);
      }
      return folder ? `${name}/${folder}` : name;
    }
    if (item.mode === 'pc') {
      const name = pcDisplayName(item, devices, fallbackPc);
      if (compact) return items.some(other => other !== item && samePcIdentity(item, other, devices))
        ? [name, item.name || item.localPath].filter(Boolean).join('·') : name;
      return [name, item.localPath || item.name].filter(Boolean).join(' · ') || fallbackPc;
    }
    return '';
  };
  if (items.length === 1) return fmtOne(items[0], false) || 'без среды';
  return items.map(it => fmtOne(it, true)).filter(Boolean).join(' + ') || 'без среды';
}

export function formatWorkspaceDetails(ws, devices = [], fallbackPc = 'пк', workspaces = []) {
  const items = workspaceItems(ws);
  if (!items.length) {
    return [
      { kind: 'heading', text: 'без среды', tone: 'muted' },
      { kind: 'detail', prefix: '└ ', text: 'файлы и папки не подключены', tone: 'dim' },
    ];
  }
  const groups = [];
  for (const item of items) {
    if (item.mode === 'pc') {
      let group = groups.find(g => g.mode === 'pc' && samePcIdentity(g.first, item, devices));
      if (!group) {
        group = { mode: 'pc', first: item, items: [] };
        groups.push(group);
      }
      group.items.push(item);
    } else if (item.mode === 'ws') {
      const wsId = String(item.wsId || item.id || '').trim();
      let group = groups.find(g => g.mode === 'ws' && String(g.first.wsId || g.first.id || '').trim() === wsId);
      if (!group) {
        group = { mode: 'ws', first: item, items: [] };
        groups.push(group);
      }
      group.items.push(item);
    } else {
      groups.push({ mode: item.mode, first: item, items: [item] });
    }
  }
  const rows = [];
  for (const group of groups) {
    if (group.mode === 'pc') {
      const device = findWorkspaceDevice(group.first, devices);
      const label = pcDisplayName(group.first, devices, fallbackPc);
      rows.push({ kind: 'heading', text: label, tone: 'foreground' });
      const devNames = new Set(
        [device?.label, group.first.deviceLabel, fallbackPc, 'пк']
          .map(s => String(s || '').trim().toLowerCase())
          .filter(Boolean)
      );
      group.items.forEach((it, idx) => {
        const prefix = idx === group.items.length - 1 ? '└ ' : '├ ';
        const rawPath = String(it.localPath || '').trim();
        const rawName = String(it.name || '').trim();
        const meaningfulName = rawName && !devNames.has(rawName.toLowerCase()) ? rawName : '';
        const text = rawPath || meaningfulName || 'папка не выбрана';
        const tone = rawPath || meaningfulName ? 'muted' : 'dim';
        rows.push({ kind: 'detail', prefix, text, tone });
      });
    } else if (group.mode === 'ws') {
      const label = wsDisplayName(group.first, workspaces);
      rows.push({ kind: 'heading', text: label, tone: 'foreground' });
      group.items.forEach((it, idx) => {
        const prefix = idx === group.items.length - 1 ? '└ ' : '├ ';
        const rp = normRel(it.relPath);
        const text = rp !== '.' ? `/${rp}` : (it.name && it.name !== it.wsId && it.name !== label ? `/${it.name}` : '/');
        rows.push({ kind: 'detail', prefix, text, tone: 'muted' });
      });
    } else if (group.mode === 'vm') {
      const rp = normRel(group.first.relPath);
      rows.push({ kind: 'heading', text: 'сервер Amadeus', tone: 'foreground' });
      rows.push({ kind: 'detail', prefix: '└ ', text: rp !== '.' ? `/${rp}` : '/', tone: 'muted' });
    } else if (group.mode === 'host') {
      rows.push({ kind: 'heading', text: 'vm Amadeus', tone: 'foreground' });
      rows.push({ kind: 'detail', prefix: '└ ', text: 'хост-машина без ограничений', tone: 'amber' });
    }
  }
  return rows;
}

export function formatComposerWorkspace(ws, devices = [], workspaces = []) {
  return workspaceItems(ws).map(item => {
    if (item.mode === 'ws') {
      const tag = wsCompactTag(item, workspaces);
      const rp = normRel(item.relPath);
      const folder = rp !== '.' ? rp.split('/').filter(Boolean).pop() : (item.name && item.name !== item.wsId ? item.name : '');
      return folder ? `${tag}·${folder}` : tag;
    }
    if (item.mode !== 'pc') return formatWorkspaceSummary(item, devices, 'пк', workspaces);
    const device = findWorkspaceDevice(item, devices);
    const pc = 'пк' + (item.number || device?.number || '');
    const path = String(item.localPath || '').trim();
    const folderFromPath = path.split(/[\\/]/).filter(Boolean).pop() || path;
    const savedName = [item.deviceLabel, device?.label, 'пк'].includes(item.name) ? '' : item.name;
    const folder = folderFromPath || savedName || device?.folderName;
    return folder ? pc + '·' + folder : pc;
  }).join(' + ') || 'без среды';
}

export function formatWorkspaceBadge(ws, devices = [], fitTextFn = (s) => s, fallbackPc = 'пк', workspaces = []) {
  const items = workspaceItems(ws);
  if (!items.length) return '[среда:без среды]';
  if (items.length === 1) {
    const it = items[0];
    if (it.mode === 'pc') {
      const devShort = fitTextFn(pcDisplayName(it, devices, fallbackPc), 12, true);
      return `[среда:${devShort}\\${fitTextFn(it.name || 'папка', 10, true)}]`;
    }
    if (it.mode === 'ws') {
      const wsShort = fitTextFn(wsDisplayName(it, workspaces), 12, true);
      const rp = normRel(it.relPath);
      const folderRaw = rp !== '.' ? (it.name || rp.split('/').filter(Boolean).pop() || rp) : (it.name || 'папка');
      const folderShort = fitTextFn(folderRaw, 10, true);
      return `[среда:${wsShort}/${folderShort}]`;
    }
    if (it.mode === 'vm') {
      return `[среда:сервер Amadeus/${fitTextFn(it.name || it.relPath || 'папка', 12, true)}]`;
    }
    if (it.mode === 'host') return '[среда:vm Amadeus]';
  }
  const parts = items.map(it => {
    if (it.mode === 'pc') return fitTextFn(pcCompactTag(it, devices, fallbackPc), 10, true);
    if (it.mode === 'ws') return fitTextFn(wsCompactTag(it, workspaces), 10, true);
    if (it.mode === 'vm') return 'вм';
    if (it.mode === 'host') return 'vm Amadeus';
    return '';
  }).filter(Boolean);
  return `[среда:${fitTextFn(parts.join(' + '), 24, true)}]`;
}

export function workspaceSidebarTag(ws, devices = [], workspaces = []) {
  const items = workspaceItems(ws);
  if (!items.length) return { text: '', hasHost: false };
  if (items.length === 1) {
    const m = items[0].mode;
    if (m === 'pc') {
      const number = findWorkspaceDevice(items[0], devices)?.number || items[0].number;
      return { text: 'пк' + (number || ''), hasHost: false };
    }
    if (m === 'ws') {
      const wsObj = findWorkspaceSatellite(items[0], workspaces);
      const num = wsNumber(items[0], wsObj);
      return { text: 'ср' + (num || ''), hasHost: false };
    }
    if (m === 'vm') return { text: 'срв', hasHost: false };
    if (m === 'host') return { text: 'vm', hasHost: true };
    return { text: '', hasHost: false };
  }
  return {
    text: `${items.length}ср`,
    hasHost: items.some(i => i.mode === 'host'),
  };
}
