import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { mcpDescription, shortDescription } from './mcp-descriptions.js?v=1.0.2';
import { localDescription, queueDescription } from './mcp-description-sync.js';
import { PALETTE } from './constants.js';
import { findWorkspaceDevice, pcDisplayName } from './workspace.js';
import { actionButton } from './ui-actions.js';

export const BUILTIN_AMADEUS_BINDING_ID = 'amadeus';
export const BUILTIN_AMADEUS_MCPS = [{ name: 'plugins', transport: 'встроенный' }];

export function isBuiltinMcpRef(ref) {
  if (!ref || typeof ref !== 'object') return false;
  return Boolean(
    ref.builtin === true ||
      ref.isBuiltin === true ||
      String(ref.bindingId || '').trim().toLowerCase() === BUILTIN_AMADEUS_BINDING_ID
  );
}

export function isBuiltinMcp(item) {
  if (!isBuiltinMcpRef(item)) return false;
  const name = String(item.name || '').trim().toLowerCase();
  return BUILTIN_AMADEUS_MCPS.some((b) => b.name === name);
}

function normMcpPcLabel(ref) {
  return String(ref?.deviceLabel || ref?.label || '').trim().toLowerCase();
}

function sameMcpPc(a, b, devices = []) {
  if (isBuiltinMcpRef(a) || isBuiltinMcpRef(b)) {
    return isBuiltinMcpRef(a) && isBuiltinMcpRef(b);
  }
  if (!a || !b) return false;
  if (a.bindingId?.startsWith('plugin:') || b.bindingId?.startsWith('plugin:')) return a.bindingId === b.bindingId;
  const devA = devices.length ? findWorkspaceDevice({ ...a, mode: 'pc' }, devices) : null;
  const devB = devices.length ? findWorkspaceDevice({ ...b, mode: 'pc' }, devices) : null;
  if (devA && devB) return devA === devB;
  if (a.bindingId && b.bindingId) return a.bindingId === b.bindingId;
  if (a.deviceId && b.deviceId) return a.deviceId === b.deviceId;
  if (a.bindingId || b.bindingId || a.deviceId || b.deviceId) {
    if (devA && b.bindingId) return devA.bindingId === b.bindingId;
    if (devB && a.bindingId) return devB.bindingId === a.bindingId;
    return false;
  }
  const la = normMcpPcLabel(a);
  return la !== '' && la === normMcpPcLabel(b);
}

export function cloneMcpList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim().toLowerCase();
    if (!name) continue;
    if (isBuiltinMcp(item)) {
      out.push({
        bindingId: BUILTIN_AMADEUS_BINDING_ID,
        deviceId: '',
        deviceLabel: 'Amadeus',
        name,
        builtin: true,
      });
      continue;
    }
    const bindingId = String(item.bindingId || '').trim();
    const deviceId = String(item.deviceId || '').trim();
    const deviceLabel = String(item.deviceLabel || item.label || '').trim();
    if (!bindingId && !deviceId && !deviceLabel) continue;
    out.push({ bindingId, deviceId, deviceLabel, name });
  }
  return out;
}

export function hasMcpItem(list, pcRef, name, devices = []) {
  const cleanName = String(name || '').trim().toLowerCase();
  if (!cleanName || !Array.isArray(list)) return false;
  return list.some((it) => it && it.name === cleanName && sameMcpPc(it, pcRef, devices));
}

export function toggleMcpItem(list, item, devices = []) {
  const cleanName = String(item?.name || '').trim().toLowerCase();
  const base = cloneMcpList(list);
  if (!cleanName) return base;
  const idx = base.findIndex((it) => it.name === cleanName && sameMcpPc(it, item, devices));
  if (idx >= 0) {
    base.splice(idx, 1);
    return base;
  }
  if (isBuiltinMcp({ ...item, name: cleanName })) {
    base.push({
      bindingId: BUILTIN_AMADEUS_BINDING_ID,
      deviceId: '',
      deviceLabel: 'Amadeus',
      name: cleanName,
      builtin: true,
    });
    return base;
  }
  base.push({
    bindingId: String(item.bindingId || '').trim(),
    deviceId: String(item.deviceId || '').trim(),
    deviceLabel: String(item.deviceLabel || item.label || '').trim(),
    name: cleanName,
  });
  return base;
}

export function sameMcpSelection(a, b, devices = []) {
  const la = cloneMcpList(a);
  const lb = cloneMcpList(b);
  if (la.length !== lb.length) return false;
  const used = new Set();
  for (const ia of la) {
    const idx = lb.findIndex((ib, j) => !used.has(j) && ib.name === ia.name && sameMcpPc(ia, ib, devices));
    if (idx < 0) return false;
    used.add(idx);
  }
  return true;
}

export function formatMcpSummary(list, devices = []) {
  const items = cloneMcpList(list);
  if (!items.length) return 'не выбрано';
  return items
    .map((it) => {
      if (it.bindingId.startsWith('plugin:')) return it.bindingId.slice(7) + '·' + it.name;
      if (isBuiltinMcp(it)) return `Amadeus·${it.name}`;
      const dev = devices.length ? findWorkspaceDevice({ ...it, mode: 'pc' }, devices) : null;
      const pcTag = dev?.number ? `пк${dev.number}` : (dev?.label || it.deviceLabel || 'пк');
      return `${pcTag}·${it.name}`;
    })
    .join(', ');
}

export function formatMcpBadge(list, devices = [], fitTextFn = (s) => s, maxW = 24) {
  const items = cloneMcpList(list);
  if (!items.length) return '[мсп]';
  const names = items.map((it) => it.name);
  return `[мсп:${fitTextFn(names.join(', '), Math.max(4, maxW - 6), true)}]`;
}

// Splits a shell-style argument string into tokens while honoring single/double quotes and escapes.
export function parseArgsString(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return [];
  const out = [];
  let cur = '';
  let quote = '';
  let inToken = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === '\\')) {
        cur += s[++i];
      } else if (ch === quote) {
        quote = '';
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        out.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) out.push(cur);
  return out;
}

export function formatArgsString(args = []) {
  if (!Array.isArray(args) || !args.length) return '';
  return args
    .map((a) => {
      const s = String(a ?? '');
      if (s === '' || /[\s"']/.test(s)) {
        return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
      }
      return s;
    })
    .join(' ');
}

export function parseKeyValueLines(raw = '', sep = '=') {
  const out = {};
  const lines = String(raw || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(sep);
    if (idx <= 0) continue;
    const k = trimmed.slice(0, idx).trim();
    const v = trimmed.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

export function formatKeyValueLines(obj, sep = '=') {
  if (!obj || typeof obj !== 'object') return '';
  return Object.entries(obj)
    .filter(([k]) => String(k || '').trim() !== '')
    .map(([k, v]) => `${k}${sep === ':' ? ': ' : '='}${v ?? ''}`)
    .join('\n');
}

function buildConfigFromForm(form) {
  const transport = form.transport === 'http' ? 'http' : 'stdio';
  const cfg = {
    name: String(form.name || '').trim().toLowerCase(),
    transport,
    enabled: true,
  };
  if (transport === 'http') {
    cfg.url = String(form.url || '').trim();
    const headers = parseKeyValueLines(form.headersText || '', ':');
    if (Object.keys(headers).length) cfg.headers = headers;
  } else {
    cfg.command = String(form.command || '').trim();
    const args = parseArgsString(form.argsText || '');
    if (args.length) cfg.args = args;
    const cwd = String(form.cwd || '').trim();
    if (cwd) cfg.cwd = cwd;
    const env = parseKeyValueLines(form.envText || '', '=');
    if (Object.keys(env).length) cfg.env = env;
  }
  return cfg;
}

function makeEmptyForm() {
  return {
    previousName: '',
    description: '',
    name: '',
    transport: 'stdio',
    enabled: true,
    command: '',
    argsText: '',
    cwd: '',
    envText: '',
    url: '',
    headersText: '',
  };
}

function makeFormFromServer(srv, description) {
  return {
    previousName: srv.name || '',
    description,
    name: srv.name || '',
    transport: srv.transport === 'http' ? 'http' : 'stdio',
    enabled: srv.enabled !== false,
    command: srv.command || '',
    argsText: formatArgsString(srv.args || []),
    cwd: srv.cwd || '',
    envText: formatKeyValueLines(srv.env, '='),
    url: srv.url || '',
    headersText: formatKeyValueLines(srv.headers, ':'),
  };
}

function formatTestSummary(res) {
  if (!res) return null;
  if (res.ok) {
    const info = [res.serverName, res.serverVersion].filter(Boolean).join(' ');
    const count = Number(res.toolCount ?? res.tools?.length ?? 0);
    const preview = Array.isArray(res.tools) && res.tools.length
      ? ': ' + res.tools.slice(0, 6).join(', ') + (res.tools.length > 6 ? ` (+${res.tools.length - 6})` : '')
      : '';
    return {
      ok: true,
      text: `✓ ок${info ? ` (${info})` : ''} · ${count} инстр.${preview}`,
    };
  }
  const tail = res.stderr ? ` · ${String(res.stderr).replace(/\s+/g, ' ').slice(0, 120)}` : '';
  return {
    ok: false,
    text: `✗ ${res.error || 'ошибка проверки'}${tail}`,
  };
}

function makeDefaultCloseBtn(id, w, onClose) {
  return {
    id,
    type: 'button',
    x: Math.max(2, w - 5),
    y: 0,
    text: '[×]',
    bg: PALETTE.background,
    label: 'закрыть',
    onActivate: onClose,
  };
}

function modalFooterPair(w, h, cancel, ok, dotId = 'm-act-dot') {
  const okW = textWidth(ok.text);
  const cancelW = textWidth(cancel.text);
  let okX = Math.max(2, w - okW - 2);
  let dotX = okX - 3;
  let cancelX = dotX - cancelW;
  let dotText = ' · ';
  let dotW = 3;
  if (cancelX < 2) {
    cancelX = 2;
    if (cancelX + cancelW + 3 + okW <= w - 1) {
      dotX = cancelX + cancelW;
      okX = dotX + 3;
    } else if (cancelX + cancelW + 1 + okW <= w - 1) {
      dotText = '·';
      dotW = 1;
      dotX = cancelX + cancelW;
      okX = dotX + 1;
    } else {
      dotText = '';
      okX = Math.max(cancelX + cancelW + 1, w - okW - 1);
    }
  }
  const items = [{ ...cancel, type: 'button', x: cancelX, y: h - 1, bg: PALETTE.background }];
  if (dotText) {
    items.push({ id: dotId, type: 'text', x: dotX, y: h - 1, width: dotW, text: dotText, color: PALETTE.muted, bg: PALETTE.background });
  }
  items.push({ ...ok, type: 'button', x: okX, y: h - 1, bg: PALETTE.background });
  return { items, cancelX, okX };
}

function buildMcpPickerModal(ctx, m, modalCloseBtn) {
  const {
    state,
    draw,
    getNative,
    refreshMe,
    refreshLocalMcps,
    bindSessionMcps,
    openMcpModal,
  } = ctx;

  const isParentPick = Boolean(m.forParentModal);
  const s = !isParentPick && m.sessionKey
    ? (state.sessions || []).find((x) => x.key === m.sessionKey)
    : null;
  const liveMcps = isParentPick ? (m.forParentModal.mcps || []) : (s?.mcps || []);
  if (!m.initialMcps) m.initialMcps = cloneMcpList(liveMcps);
  if (!m.draftMcps) m.draftMcps = cloneMcpList(liveMcps);

  const nativeApp = getNative?.();
  const localDevLabel = String(state.pcMount?.deviceLabel || '').trim();
  const unifiedDevices = Array.isArray(state.me?.devices) ? state.me.devices : [];
  const baseDevicesList = unifiedDevices.length
    ? unifiedDevices.map((d) => ({ ...d }))
    : (state.me?.pairedDevices || []).map((p) => {
        const on = (state.me?.activeDevices || []).find((a) => a.bindingId === p.id || a.label === p.label);
        return {
          bindingId: p.id,
          deviceId: on?.id || '',
          label: on?.label || p.label || 'ПК',
          online: Boolean(on),
          mcpOnline: Boolean(on),
          folderName: on?.folderName || '',
          mcps: Array.isArray(on?.mcps) ? on.mcps : [],
        };
      });
  const localDevice = nativeApp && findWorkspaceDevice(
    {
      mode: 'pc',
      bindingId: state.pcMount?.bindingId,
      deviceId: state.pcMount?.deviceId,
      deviceLabel: localDevLabel,
    },
    baseDevicesList
  );
  const pcDevicesList =
    nativeApp && !localDevice
      ? [
          {
            bindingId: state.pcMount?.bindingId || '',
            deviceId: state.pcMount?.deviceId || '',
            label: localDevLabel || (state.platform === 'darwin' ? 'этот mac' : 'этот пк'),
            online: Boolean(state.pcMount?.connected),
            mcpOnline: Boolean(state.pcMount?.deviceId || state.pcMount?.connected),
            folderName: state.pcMount?.name || '',
            mcps: Array.isArray(state.localMcps)
              ? state.localMcps.map((srv) => ({ name: srv.name, transport: srv.transport || 'stdio' }))
              : [],
            isLocalOnly: true,
          },
          ...baseDevicesList,
        ]
      : baseDevicesList;
  const amadeusSource = {
    bindingId: BUILTIN_AMADEUS_BINDING_ID,
    deviceId: '',
    label: 'Amadeus',
    online: true,
    mcpOnline: true,
    isBuiltin: true,
    mcps: BUILTIN_AMADEUS_MCPS.map((srv) => ({ name: srv.name, transport: srv.transport })),
  };
  // Keep selected but offline plugin servers visible so they can be deselected.
  const pluginSources = new Map();
  for (const item of [...(m.pluginMcps || []), ...(m.draftMcps || [])]) {
    const key = item.bindingId;
    if (!key?.startsWith('plugin:') || pluginSources.has(key)) continue;
    const mcps = (m.pluginMcps || []).filter(entry => entry.bindingId === key);
    pluginSources.set(key, {
      bindingId: key, label: key.slice(7), isPlugin: true, online: mcps.length > 0, mcps,
    });
  }
  const devicesList = [amadeusSource, ...pluginSources.values(), ...pcDevicesList];

  const pcKeyFor = (dev) =>
    dev?.isBuiltin ? 'builtin:amadeus' : 'pc:' + (dev?.bindingId || dev?.deviceId || dev?.label || 'local');
  const isLocalDevice = (dev) =>
    Boolean(!dev?.isBuiltin && nativeApp && (dev?.isLocalOnly || (dev && dev === localDevice)));
  const pcRefFor = (dev) =>
    dev?.isBuiltin
      ? { bindingId: BUILTIN_AMADEUS_BINDING_ID, deviceId: '', deviceLabel: 'Amadeus', builtin: true }
      : {
          bindingId: dev?.bindingId || '',
          deviceId: dev?.deviceId || '',
          deviceLabel: dev?.label || localDevLabel || 'ПК',
        };
  const isPcMcpOnline = (dev) => {
    if (!dev) return false;
    if (dev.isBuiltin) return true;
    if (dev.isPlugin) return dev.online;
    if (dev.isLocalOnly) return Boolean(state.pcMount?.deviceId || state.pcMount?.connected);
    return Boolean(state.clientConnected && (dev.mcpOnline || dev.online));
  };

  const countSelectedOnPc = (dev) => {
    const ref = pcRefFor(dev);
    return (m.draftMcps || []).filter((it) => sameMcpPc(it, ref, pcDevicesList)).length;
  };

  if (!m.selectedPcKey || !devicesList.some((d) => pcKeyFor(d) === m.selectedPcKey)) {
    const withSel = devicesList.find((d) => countSelectedOnPc(d) > 0);
    const localFirst = localDevice || pcDevicesList.find((d) => isPcMcpOnline(d));
    const chosen = withSel || localFirst || amadeusSource;
    m.selectedPcKey = chosen ? pcKeyFor(chosen) : '';
  }
  const activeDev = devicesList.find((d) => pcKeyFor(d) === m.selectedPcKey) || devicesList[0] || null;

  const isChanged = !sameMcpSelection(m.initialMcps, m.draftMcps, pcDevicesList);

  const w = Math.max(44, Math.min(state.cols - 4, 84));
  const splitX = Math.max(22, Math.min(34, Math.floor(w * 0.4)));
  const leftInnerW = Math.max(16, splitX - 3);
  const rightX = splitX + 2;
  const rightW = Math.max(16, w - rightX - 2);
  const h = Math.max(12, Math.min(state.rows - 2, 16));
  const footDivY = h - 3;
  const bodyTop = 2;
  const bodyH = Math.max(4, footDivY - bodyTop);
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.max(1, Math.floor((state.rows - h) / 2));

  const dismiss = () => {
    if (m.busy) return;
    state.modal = isParentPick ? m.forParentModal : null;
    draw();
  };

  const commitApply = async () => {
    if (m.busy || !isChanged) return;
    const payload = cloneMcpList(m.draftMcps);
    if (isParentPick) {
      m.forParentModal.mcps = payload;
      state.modal = m.forParentModal;
      draw();
    } else if (typeof bindSessionMcps === 'function') {
      m.busy = true;
      draw();
      try {
        await bindSessionMcps(payload, m.sessionKey);
      } finally {
        m.busy = false;
        draw();
      }
    }
  };

  const borderCol = PALETTE.muted;
  const closeBtnFn = typeof modalCloseBtn === 'function' ? modalCloseBtn : makeDefaultCloseBtn;
  const applyTxt = m.busy ? '[сохранение…]' : '[применить]';
  const footerPair = modalFooterPair(
    w,
    h,
    { id: 'mp-cancel', text: '[отмена]', disabled: Boolean(m.busy), label: 'отмена', onActivate: dismiss },
    {
      id: 'mp-apply',
      text: applyTxt,
      intent: 'success',
      disabled: Boolean(m.busy) || !isChanged,
      label: 'применить выбранные мсп',
      onActivate: commitApply,
    },
    'mp-act-dot'
  );

  const editAvailFull = '[изменить доступные мсп]';
  const editAvailShort = '[доступные мсп]';
  const editAvailMin = '[настроить]';
  const editAvailTxt =
    2 + textWidth(editAvailFull) + 2 <= footerPair.cancelX
      ? editAvailFull
      : 2 + textWidth(editAvailShort) + 2 <= footerPair.cancelX
        ? editAvailShort
        : editAvailMin;
  const footLine = `выбрано: ${formatMcpSummary(m.draftMcps, pcDevicesList)}`;

  const leftItems = [];
  if (!devicesList.length) {
    leftItems.push({
      id: 'mp-no-pc',
      type: 'text',
      x: 0,
      y: 0,
      width: leftInnerW,
      wrap: true,
      text: 'нет подключённых пк',
      color: PALETTE.dim,
    });
  } else {
    const leftNeedsScroll = devicesList.length > bodyH;
    const leftBtnW = leftNeedsScroll ? Math.max(12, leftInnerW - 1) : leftInnerW;
    devicesList.forEach((dev, idx) => {
      const key = pcKeyFor(dev);
      const active = key === m.selectedPcKey;
      const online = isPcMcpOnline(dev);
      const selCount = countSelectedOnPc(dev);
      const dispName = dev.isBuiltin ? 'Amadeus' : dev.isPlugin ? 'плагин · ' + dev.label : pcDisplayName(dev);
      const lblX = 2;
      const btnW = Math.max(8, leftBtnW - lblX);
      const maxLblW = Math.max(6, btnW - (active ? 4 : 2));
      const lbl = fitText(dispName, maxLblW, true);
      leftItems.push(
        {
          id: `mp-dot-${idx}`,
          type: 'text',
          x: 0,
          y: idx,
          width: 2,
          text: online ? '●' : '○',
          color: online ? PALETTE.green : PALETTE.dim,
        },
        {
          id: `mp-pc-${idx}`,
          type: 'button',
          x: lblX,
          y: idx,
          width: btnW,
          fullHitWidth: true,
          label: dispName,
          text: active ? `[▸ ${lbl}]` : `[${lbl}]`,
          onActivate: () => {
            m.selectedPcKey = key;
            draw();
          },
        }
      );
    });
  }

  const mpRefRight = Math.max(5, w - 8);
  const mpRefBtn = actionButton('refresh', {
    id: 'mp-ref',
    x: 0,
    y: 0,
    room: Math.max(3, mpRefRight - 12),
    onActivate: () => {
      refreshMe?.(true);
      refreshLocalMcps?.();
    },
  });
  mpRefBtn.x = Math.max(2, mpRefRight - textWidth(mpRefBtn.text));
  mpRefBtn.bg = PALETTE.background;
  mpRefBtn.label = 'обновить список пк и мсп';

  const items = [
    {
      id: 'mp-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: 'мсп',
      color: borderCol,
      dividers: [footDivY],
    },
    {
      id: 'mp-col-div',
      type: 'vline',
      x: splitX,
      y: 1,
      height: Math.max(1, footDivY - 1),
      color: borderCol,
    },
    {
      id: 'mp-col-join',
      type: 'text',
      x: splitX,
      y: footDivY,
      width: 1,
      text: '┴',
      color: borderCol,
    },
    mpRefBtn,
    {
      id: 'mp-hdr-dot',
      type: 'text',
      x: Math.max(5, w - 8),
      y: 0,
      width: 3,
      text: ' · ',
      color: PALETTE.muted,
      bg: PALETTE.background,
    },
    {
      ...closeBtnFn('mp-close', w, dismiss),
      disabled: Boolean(m.busy),
    },
    {
      id: 'mp-pc-scroll',
      type: 'scroll',
      x: 2,
      y: bodyTop,
      width: splitX - 2,
      height: bodyH,
      label: 'список пк',
      contentRows: Math.max(bodyH, devicesList.length || 1),
      items: leftItems,
    },
  ];

  if (activeDev) {
    const isThisMachine = isLocalDevice(activeDev);
    const online = isPcMcpOnline(activeDev);
    const statusDot = online
      ? '● онлайн'
      : activeDev.isLocalOnly
        ? '○ не подключено'
        : state.clientConnected
          ? '○ офлайн'
          : '? статус неизвестен';
    const statusCol = online ? PALETTE.green : PALETTE.dim;

    const mcpMap = new Map();
    const remoteList = Array.isArray(activeDev.mcps) ? activeDev.mcps : [];
    for (const srv of remoteList) {
      if (!srv?.name) continue;
      const nm = String(srv.name).trim().toLowerCase();
      if (!nm) continue;
      const tr = activeDev.isPlugin ? 'плагин' : activeDev.isBuiltin
        ? String(srv.transport || 'встроенный')
        : srv.transport === 'http'
          ? 'http'
          : 'stdio';
      mcpMap.set(nm, { name: nm, description: srv.description, transport: tr, unavailable: false });
    }
    if (isThisMachine && Array.isArray(state.localMcps)) {
      for (const srv of state.localMcps) {
        if (!srv?.name) continue;
        const nm = String(srv.name).trim().toLowerCase();
        if (!nm) continue;
        mcpMap.set(nm, { name: nm, transport: srv.transport === 'http' ? 'http' : 'stdio', unavailable: false });
      }
    }
    const activeRef = pcRefFor(activeDev);
    for (const sel of m.draftMcps || []) {
      if (!sameMcpPc(sel, activeRef, pcDevicesList)) continue;
      if (!mcpMap.has(sel.name)) {
        mcpMap.set(sel.name, { name: sel.name, transport: '', unavailable: true });
      }
    }

    const mcpEntries = [...mcpMap.values()].sort((a, b) => a.name.localeCompare(b.name));
    const rightScrollY = bodyTop + 2;
    const rightScrollH = Math.max(2, footDivY - rightScrollY);
    const rightItems = [];

    if (!mcpEntries.length) {
      const emptyMsg = !online && !isThisMachine
        ? 'пк офлайн — список мсп появится после подключения.'
        : isThisMachine
          ? 'на этом пк нет настроенных мсп. нажми «изменить доступные мсп» снизу.'
          : 'на этом пк нет настроенных мсп.';
      const wrapped = wrapWords(emptyMsg, Math.max(12, rightW));
      wrapped.slice(0, rightScrollH).forEach((line, li) => {
        rightItems.push({
          id: `mp-empty-${li}`,
          type: 'text',
          x: 0,
          y: li,
          width: rightW,
          text: line,
          color: PALETTE.dim,
        });
      });
    } else {
      const needsScroll = mcpEntries.length > rightScrollH;
      const rowW = needsScroll ? Math.max(12, rightW - 1) : rightW;
      mcpEntries.forEach((srv, si) => {
        const checked = hasMcpItem(m.draftMcps, activeRef, srv.name, pcDevicesList);
        const toggleThis = () => {
          m.draftMcps = toggleMcpItem(
            m.draftMcps,
            { ...activeRef, name: srv.name },
            pcDevicesList
          );
          draw();
        };
        const description = mcpDescription({ ...activeRef, ...srv }, state.me?.mcpDescriptions);
        const suffix = srv.unavailable ? ' · недоступен' :
          ' · ' + (description === srv.name ? srv.transport : description);
        const nameMaxW = Math.max(6, rowW - 6);
        const nameTxt = fitText(srv.name, nameMaxW, true);
        const btnTxt = `[${nameTxt}]`;
        const btnX = 4;
        const btnW = textWidth(btnTxt);
        rightItems.push(
          {
            id: `mp-chk-${si}`,
            type: 'button',
            x: 0,
            y: si,
            width: 3,
            label: `${checked ? 'выключить' : 'включить'} ${srv.name}`,
            text: checked ? '[✓]' : '[ ]',
            onActivate: toggleThis,
          },
          {
            id: `mp-srv-${si}`,
            type: 'button',
            x: btnX,
            y: si,
            width: btnW,
            label: srv.name + suffix,
            text: btnTxt,
            onActivate: toggleThis,
          }
        );
        if (suffix && btnX + btnW + 1 < rowW) {
          rightItems.push({
            id: `mp-tag-${si}`,
            type: 'text',
            x: btnX + btnW,
            y: si,
            width: Math.max(1, rowW - (btnX + btnW)),
            text: fitText(suffix, Math.max(1, rowW - (btnX + btnW)), true),
            color: PALETTE.dim,
          });
        }
      });
    }

    items.push(
      {
        id: 'mp-dev-st',
        type: 'rich',
        x: rightX,
        y: bodyTop,
        width: rightW,
        runs: activeDev.isBuiltin
          ? [
              { text: '● онлайн', color: PALETTE.green },
              { text: ' · встроенные мсп Amadeus', color: PALETTE.muted },
            ]
          : [
              { text: statusDot, color: statusCol },
              ...(isThisMachine ? [{ text: ' · этот пк', color: PALETTE.muted }] : []),
            ],
      },
      {
        id: 'mp-srv-scroll',
        type: 'scroll',
        x: rightX,
        y: rightScrollY,
        width: Math.max(10, w - rightX - 1),
        height: rightScrollH,
        label: 'доступные мсп',
        contentRows: Math.max(rightScrollH, mcpEntries.length || rightItems.length || 1),
        items: rightItems,
      }
    );
  } else {
    items.push({
      id: 'mp-no-pc-hint',
      type: 'text',
      x: rightX,
      y: bodyTop,
      width: rightW,
      height: bodyH,
      wrap: true,
      text: 'подключи десктоп-клиент Amadeus на пк, чтобы выбирать локальные мсп для диалога.',
      color: PALETTE.dim,
    });
  }

  items.push(
    {
      id: 'mp-footer',
      type: 'text',
      x: 3,
      y: h - 2,
      width: w - 6,
      text: footLine,
      color: PALETTE.muted,
      marquee: true,
    },
    ...(2 + textWidth(editAvailTxt) + 1 <= footerPair.cancelX
      ? [
          {
            id: 'mp-edit-avail',
            type: 'button',
            x: 2,
            y: h - 1,
            text: editAvailTxt,
            disabled: Boolean(m.busy),
            bg: PALETTE.background,
            label: 'открыть подключенные мсп на этом пк',
            onActivate: () => {
              openMcpModal?.({ returnToModal: m });
            },
          },
        ]
      : []),
    ...footerPair.items
  );

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: 'мсп',
    onDismiss: dismiss,
    items,
  };
}

export function buildMcpModal(ctx, m, modalCloseBtn) {
  if (!m) return null;
  const closeBtnFn = typeof modalCloseBtn === 'function' ? modalCloseBtn : makeDefaultCloseBtn;
  if (m.kind === 'mcp-picker') return buildMcpPickerModal(ctx, m, closeBtnFn);
  if (m.kind !== 'mcp-manager') return null;
  const { state, frame, draw, showNotice, getNative, refreshLocalMcps, refreshMe } = ctx;
  const native = getNative?.();

  const w = Math.max(44, Math.min(state.cols - 4, 78));
  const h = Math.max(16, Math.min(state.rows - 2, 28));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.max(1, Math.floor((state.rows - h) / 2));
  const innerW = w - 6;

  const closeModal = () => {
    if (m.busy) return;
    if (m.returnToModal) {
      state.modal = m.returnToModal;
      refreshMe?.(true);
      refreshLocalMcps?.();
    } else {
      state.modal = null;
    }
    draw();
  };

  if (!native || !native.listMcpServers) {
    const naW = Math.max(26, Math.min(state.cols - 4, 48));
    const naLines = wrapWords('мсп настраивается в десктоп приложении', Math.max(14, naW - 6));
    const naH = 6 + naLines.length;
    const naX = Math.floor((state.cols - naW) / 2);
    const naY = Math.max(1, Math.floor((state.rows - naH) / 2));
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x: naX,
      y: naY,
      width: naW,
      height: naH,
      label: 'подключенные мсп',
      onDismiss: closeModal,
      items: [
        { id: 'mcp-box', type: 'box', x: 0, y: 0, width: naW, height: naH, title: 'подключенные мсп', color: PALETTE.muted },
        closeBtnFn('mcp-close', naW, closeModal),
        ...naLines.map((line, idx) => ({
          id: `mcp-na-${idx}`,
          type: 'text',
          x: 3,
          y: 2 + idx,
          width: naW - 6,
          text: line,
          color: PALETTE.muted,
        })),
        { id: 'mcp-ok', type: 'button', x: 3, y: 3 + naLines.length, text: m.returnToModal ? '[назад]' : '[закрыть]', onActivate: closeModal },
      ],
    };
  }

  const servers = Array.isArray(state.localMcps) ? state.localMcps : [];
  const view = m.view || 'list';
  const testResults = m.testResults || (m.testResults = {});
  const devLabel = state.pcMount?.deviceLabel || 'этот пк';

  const applyServerList = (list) => {
    state.localMcps = Array.isArray(list) ? list : [];
    draw();
  };

  const runTest = async (cfg, resultKey) => {
    if (m.busy) return;
    m.busy = true;
    m.error = '';
    testResults[resultKey] = { testing: true, text: 'проверка подключения…' };
    draw();
    try {
      const res = await native.testMcpServer(cfg);
      testResults[resultKey] = formatTestSummary(res);
    } catch (err) {
      testResults[resultKey] = { ok: false, text: '✗ ' + (err?.message || String(err)) };
    } finally {
      m.busy = false;
      draw();
    }
  };

  // ==================== VIEW 2: FORM (ADD / EDIT) ====================
  if (view === 'form') {
    const form = m.form || (m.form = makeEmptyForm());
    const isEdit = Boolean(form.previousName);
    const isHttp = form.transport === 'http';
    const scrollH = Math.max(6, h - 4 - (m.error ? 1 : 0));
    const contentW = Math.max(20, w - 6);

    const submitForm = async () => {
      if (m.busy) return;
      const description = shortDescription(form.description);
      if (form.description?.trim() && !description) {
        m.error = 'до 30 слов (240 симв.) или оставь поле пустым';
        draw();
        return;
      }
      const owner = state.me.owner;
      const cfg = buildConfigFromForm(form);
      m.busy = true;
      m.error = '';
      draw();
      try {
        const list = await native.saveMcpServer(cfg, form.previousName || '');
        const synced = await queueDescription(state, ctx.api, owner, cfg.name, description, form.previousName);
        applyServerList(list);
        m.view = 'list';
        m.form = null;
        m.error = '';
        showNotice(synced ? `мсп "${cfg.name}" сохранён` : 'мсп сохранён · описание ждёт синхронизации');
      } catch (err) {
        m.error = typeof err === 'string' ? err : err?.message || 'ошибка сохранения';
      } finally {
        m.busy = false;
        draw();
      }
    };

    const formItems = [];
    let cy = 0;

    formItems.push(
      { id: 'mcpf-name-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'имя (латиница, цифры, - и _):', color: PALETTE.dim },
      {
        id: 'mcpf-name',
        type: 'input',
        x: 1,
        y: cy + 1,
        width: contentW - 2,
        value: form.name || '',
        placeholder: 'blender, github, unity…',
        label: 'имя мсп-сервера',
        maxLength: 32,
        onInput: (v) => { form.name = v; if (m.error) { m.error = ''; draw(); } },
        onSubmit: submitForm,
      }
    );
    cy += 3;

    formItems.push(
      { id: 'mcpf-desc-lbl', type: 'text', x: 1, y: cy, width: contentW,
        text: 'описание для агента · до 30 слов', color: PALETTE.dim },
      {
        id: 'mcpf-desc', type: 'input', x: 1, y: cy + 1, width: contentW - 2,
        value: form.description || '', maxLength: 240,
        label: 'описание для агента, необязательно, до 30 слов и 240 символов', placeholder: 'редактирование трёхмерных сцен',
        onInput: (v) => { form.description = v; if (m.error) { m.error = ''; draw(); } },
        onSubmit: submitForm,
      }
    );
    cy += 3;

    const stdioTxt = !isHttp ? '[● stdio (команда)]' : '[○ stdio (команда)]';
    const httpTxt = isHttp ? '[● http / sse (url)]' : '[○ http / sse (url)]';
    formItems.push(
      { id: 'mcpf-tr-lbl', type: 'text', x: 1, y: cy, width: 14, text: 'тип:', color: PALETTE.dim },
      {
        id: 'mcpf-tr-stdio',
        type: 'button',
        x: 6,
        y: cy,
        text: stdioTxt,
        onActivate: () => { form.transport = 'stdio'; m.error = ''; draw(); },
      },
      {
        id: 'mcpf-tr-http',
        type: 'button',
        x: 7 + textWidth(stdioTxt),
        y: cy,
        text: httpTxt,
        onActivate: () => { form.transport = 'http'; m.error = ''; draw(); },
      }
    );
    cy += 2;

    if (!isHttp) {
      formItems.push(
        { id: 'mcpf-cmd-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'команда запуска:', color: PALETTE.dim },
        {
          id: 'mcpf-cmd',
          type: 'input',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          value: form.command || '',
          placeholder: 'npx / uvx / python / путь к бинарнику',
          label: 'команда запуска мсп',
          maxLength: 260,
          onInput: (v) => { form.command = v; if (m.error) { m.error = ''; draw(); } },
          onSubmit: submitForm,
        }
      );
      cy += 3;

      formItems.push(
        { id: 'mcpf-args-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'аргументы (через пробел, можно в "кавычках"):', color: PALETTE.dim },
        {
          id: 'mcpf-args',
          type: 'input',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          value: form.argsText || '',
          placeholder: '-y @modelcontextprotocol/server-filesystem C:\\Projects',
          label: 'аргументы команды',
          maxLength: 600,
          onInput: (v) => { form.argsText = v; },
          onSubmit: submitForm,
        }
      );
      cy += 3;

      formItems.push(
        { id: 'mcpf-cwd-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'рабочая папка (опционально):', color: PALETTE.dim },
        {
          id: 'mcpf-cwd',
          type: 'input',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          value: form.cwd || '',
          placeholder: 'пусто = папка проекта или домашняя',
          label: 'рабочая папка мсп',
          maxLength: 300,
          onInput: (v) => { form.cwd = v; },
          onSubmit: submitForm,
        }
      );
      cy += 3;

      formItems.push(
        { id: 'mcpf-env-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'переменные среды (KEY=VALUE по строкам, опционально):', color: PALETTE.dim },
        {
          id: 'mcpf-env',
          type: 'textarea',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          height: 3,
          noUnderline: true,
          value: form.envText || '',
          placeholder: 'API_KEY=...\nPORT=9876',
          label: 'переменные окружения',
          onInput: (v) => { form.envText = v; },
        }
      );
      cy += 5;
    } else {
      formItems.push(
        { id: 'mcpf-url-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'url локального мсп-сервера:', color: PALETTE.dim },
        {
          id: 'mcpf-url',
          type: 'input',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          value: form.url || '',
          placeholder: 'http://127.0.0.1:8080/mcp',
          label: 'url мсп-сервера',
          maxLength: 400,
          onInput: (v) => { form.url = v; if (m.error) { m.error = ''; draw(); } },
          onSubmit: submitForm,
        }
      );
      cy += 3;

      formItems.push(
        { id: 'mcpf-hdr-lbl', type: 'text', x: 1, y: cy, width: contentW, text: 'http-заголовки (Key: Value по строкам, опционально):', color: PALETTE.dim },
        {
          id: 'mcpf-hdr',
          type: 'textarea',
          x: 1,
          y: cy + 1,
          width: contentW - 2,
          height: 3,
          noUnderline: true,
          value: form.headersText || '',
          placeholder: 'Authorization: Bearer ...',
          label: 'http-заголовки',
          onInput: (v) => { form.headersText = v; },
        }
      );
      cy += 5;
    }

    const formTest = testResults.__form__;
    if (formTest) {
      const lines = wrapWords(formTest.text, Math.max(12, contentW - 2));
      for (let i = 0; i < Math.min(3, lines.length); i++) {
        formItems.push({
          id: `mcpf-tr-${i}`,
          type: 'text',
          x: 1,
          y: cy + i,
          width: contentW - 2,
          text: lines[i],
          color: formTest.testing ? PALETTE.muted : formTest.ok ? PALETTE.green : PALETTE.amber,
        });
      }
      cy += Math.min(3, lines.length) + 1;
    }

    const saveTxt = m.busy ? '[сохранение…]' : '[сохранить]';
    const testTxt = '[проверить]';
    const formPair = modalFooterPair(
      w,
      h,
      {
        id: 'mcpf-back',
        text: '[отмена]',
        label: 'назад',
        disabled: Boolean(m.busy),
        onActivate: () => {
          m.view = 'list';
          m.form = null;
          m.error = '';
          delete testResults.__form__;
          draw();
        },
      },
      {
        id: 'mcpf-save',
        text: saveTxt,
        intent: 'success',
        disabled: Boolean(m.busy),
        onActivate: submitForm,
      },
      'mcpf-act-dot'
    );
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: isEdit ? `мсп ${form.previousName}` : 'новый мсп',
      onDismiss: closeModal,
      items: [
        {
          id: 'mcpf-box',
          type: 'box',
          x: 0,
          y: 0,
          width: w,
          height: h,
          title: fitText(isEdit ? `мсп · ${form.previousName}` : 'новый мсп', Math.max(10, w - 10), true),
          color: PALETTE.muted,
        },
        closeBtnFn('mcpf-close', w, closeModal),
        ...(m.error ? [{
          id: 'mcpf-error', type: 'text', x: 3, y: h - 2, width: innerW,
          text: fitText(m.error, innerW, true), color: PALETTE.negative,
        }] : []),
        {
          id: 'mcpf-scroll',
          type: 'scroll',
          x: 2,
          y: 2,
          width: w - 2,
          height: scrollH,
          label: 'форма мсп',
          contentRows: Math.max(scrollH, cy + 1),
          items: formItems,
        },
        ...(2 + textWidth(testTxt) + 1 <= formPair.cancelX
          ? [
              {
                id: 'mcpf-test',
                type: 'button',
                x: 2,
                y: h - 1,
                text: testTxt,
                bg: PALETTE.background,
                disabled: Boolean(m.busy),
                onActivate: () => runTest(buildConfigFromForm(form), '__form__'),
              },
            ]
          : []),
        ...formPair.items,
      ],
    };
  }

  // ==================== VIEW 3: JSON IMPORT ====================
  if (view === 'import') {
    const taH = Math.max(6, h - 6 - (m.error ? 1 : 0));
    const submitImport = async () => {
      if (m.busy) return;
      m.busy = true;
      m.error = '';
      draw();
      try {
        const list = await native.importMcpJson(m.jsonText || '');
        applyServerList(list);
        m.view = 'list';
        m.jsonText = '';
        m.error = '';
        showNotice('мсп из json импортированы');
      } catch (err) {
        m.error = typeof err === 'string' ? err : err?.message || 'ошибка разбора json';
      } finally {
        m.busy = false;
        draw();
      }
    };

    const impTxt = m.busy ? '[импорт…]' : '[импортировать]';
    const loadCurTxt = '[текущий конфиг]';
    const impPair = modalFooterPair(
      w,
      h,
      {
        id: 'mcpi-back',
        text: '[отмена]',
        label: 'назад',
        disabled: Boolean(m.busy),
        onActivate: () => {
          m.view = 'list';
          m.error = '';
          draw();
        },
      },
      {
        id: 'mcpi-go',
        text: impTxt,
        intent: 'success',
        disabled: Boolean(m.busy),
        onActivate: submitImport,
      },
      'mcpi-act-dot'
    );

    const items = [
      {
        id: 'mcpi-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: fitText('вставить json конфиг мсп', Math.max(10, w - 10), true),
        color: PALETTE.muted,
      },
      closeBtnFn('mcpi-close', w, closeModal),
      {
        id: 'mcpi-hint',
        type: 'text',
        x: 3,
        y: 2,
        width: innerW,
        text: fitText('формат claude/cursor: {"mcpServers": {"name": {"command": "...", "args": [...]}}}', innerW, true),
        color: PALETTE.muted,
      },
      {
        id: 'mcpi-ta',
        type: 'textarea',
        x: 3,
        y: 4,
        width: innerW,
        height: taH,
        noUnderline: true,
        value: m.jsonText || '',
        placeholder: '{\n  "mcpServers": {\n    "blender": { "command": "uvx", "args": ["blender-mcp"] }\n  }\n}',
        label: 'json конфиг мсп',
        onInput: (v) => { m.jsonText = v; if (m.error) { m.error = ''; draw(); } },
      },
    ];
    if (m.error) {
      items.push({
        id: 'mcpi-err',
        type: 'text',
        x: 3,
        y: h - 2,
        width: innerW,
        text: fitText(m.error, innerW, true),
        color: PALETTE.amber,
      });
    }
    if (2 + textWidth(loadCurTxt) + 1 <= impPair.cancelX) {
      items.push({
        id: 'mcpi-cur',
        type: 'button',
        x: 2,
        y: h - 1,
        text: loadCurTxt,
        bg: PALETTE.background,
        disabled: Boolean(m.busy),
        onActivate: async () => {
          try {
            m.jsonText = await native.exportMcpJson();
            m.error = '';
            draw();
            setTimeout(() => frame.focus('mcpi-ta'), 0);
          } catch (err) {
            m.error = err?.message || String(err);
            draw();
          }
        },
      });
    }
    items.push(...impPair.items);

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'импорт json мсп',
      onDismiss: closeModal,
      items,
    };
  }

  // ==================== VIEW 1: LIST ====================
  const addTxt = '[добавить]';
  const pasteTxt = '[вставить json]';
  const fileTxt = '[mcp.json]';
  const hasListErr = Boolean(m.error);
  const scrollH = Math.max(4, h - 3 - (hasListErr ? 1 : 0));
  const contentW = Math.max(20, w - 6);
  const listItems = [];
  let cy = 0;

  const section = (id, title) => {
    const width = w - 4;
    const prefix = '─' + title;
    listItems.push({
      id, type: 'text', x: 0, y: cy++, width, color: PALETTE.muted,
      text: prefix + '─'.repeat(Math.max(0, width - textWidth(prefix))),
    });
  };
  const line = (id, text, indent = 3) => listItems.push({
    id, type: 'text', x: indent, y: cy++, width: contentW - indent,
    text: fitText(text, contentW - indent, true), color: indent === 1 ? PALETTE.foreground : PALETTE.muted,
  });
  const actions = buttons => {
    let bx = 3;
    for (const button of buttons) {
      const width = textWidth(button.text);
      if (bx > 3 && bx + width > contentW) { cy++; bx = 3; }
      listItems.push({ type: 'button', x: bx, y: cy, disabled: Boolean(m.busy), ...button });
      bx += width + 1;
    }
    cy += 2;
  };
  const runAction = async action => {
    if (m.busy) return;
    m.busy = true;
    m.error = '';
    draw();
    try {
      await action();
    } catch (err) {
      m.error = err?.message || String(err);
    } finally {
      m.busy = false;
      draw();
    }
  };

  section('mcp-builtin-heading', 'встроенные мсп');
  const picker = m.returnToModal?.kind === 'mcp-picker' ? m.returnToModal : null;
  const session = picker ? null : ctx.activeSession?.();
  const canToggle = Boolean(picker || (session?.key && !session.legacy && !session.key.startsWith('legacy:')));
  const selected = picker ? picker.draftMcps : session?.mcps;
  const scope = picker?.forParentModal ? 'для проекта' : canToggle ? 'для этого чата' : 'открой чат для выбора';
  for (const srv of BUILTIN_AMADEUS_MCPS) {
    const item = { name: srv.name, bindingId: BUILTIN_AMADEUS_BINDING_ID, builtin: true };
    const enabled = hasMcpItem(selected, item, srv.name);
    line('mcp-builtin-' + srv.name, '• ' + srv.name + ' · ' + scope, 1);
    line('mcp-builtin-desc-' + srv.name, mcpDescription(item));
    actions([{
      id: 'mcp-builtin-toggle-' + srv.name, text: enabled ? '[выключить]' : '[включить]',
      disabled: m.busy || !canToggle,
      onActivate: () => runAction(async () => {
        if (!canToggle) return;
        const mcps = toggleMcpItem(selected, item);
        if (mcps.length > 32) throw new Error('уже выбрано 32 мсп');
        if (picker) {
          picker.draftMcps = mcps;
          return;
        }
        const saved = await ctx.api('/app/api/sessions/mcps', {
          method: 'POST', body: JSON.stringify({ sessionKey: session.key, mcps }),
        });
        const current = state.sessions?.find(s => s.key === session.key) || session;
        current.mcps = cloneMcpList(saved.mcps);
      }),
    }]);
  }

  section('mcp-local-heading', 'локальные мсп');
  if (!servers.length) {
    listItems.push({
      id: 'mcp-empty', type: 'text', x: 3, y: cy++, width: contentW - 4,
      text: 'на этом пк нет локальных мсп', color: PALETTE.muted,
    });
    cy++;
  } else {
    for (const srv of servers) {
      const kindTag = srv.transport === 'http' ? 'http' : 'stdio';
      const displayName = fitText(srv.name, contentW - 6 - textWidth(kindTag), true);
      const detail = srv.transport === 'http'
        ? (srv.url || '')
        : [srv.command, ...(srv.args || [])].filter(Boolean).join(' ');

      listItems.push(
        {
          id: `mcp-dot-${srv.name}`,
          type: 'text',
          x: 1,
          y: cy,
          width: 2,
          text: '•',
          color: PALETTE.muted,
        },
        {
          id: `mcp-name-${srv.name}`,
          type: 'text',
          x: 3,
          y: cy,
          width: textWidth(displayName),
          text: displayName,
          color: PALETTE.foreground,
        },
        {
          id: `mcp-kind-${srv.name}`,
          type: 'text',
          x: 4 + textWidth(displayName),
          y: cy,
          width: textWidth(kindTag) + 2,
          text: `· ${kindTag}`,
          color: PALETTE.dim,
        }
      );

      const description = localDescription(state, srv.name);
      if (description) {
        listItems.push({
          id: `mcp-description-${srv.name}`, type: 'text', x: 3, y: cy + 1,
          width: contentW - 4, text: fitText(description, contentW - 4, true), color: PALETTE.muted,
        });
        cy++;
      }
      if (detail) {
        listItems.push({
          id: `mcp-det-${srv.name}`,
          type: 'text',
          x: 3,
          y: cy + 1,
          width: contentW - 4,
          text: fitText(detail, contentW - 4, true),
          color: PALETTE.muted,
        });
        cy += 2;
      } else {
        cy += 1;
      }

      const tstTxt = '[тест]';
      const edtTxt = '[ред.]';
      const delTxt = '[удалить]';
      let bx = 3;

      listItems.push({
        id: `mcp-tst-${srv.name}`,
        type: 'button',
        x: bx,
        y: cy,
        text: tstTxt,
        disabled: Boolean(m.busy),
        onActivate: () => runTest(srv, srv.name),
      });
      bx += textWidth(tstTxt) + 1;

      listItems.push({
        id: `mcp-edt-${srv.name}`,
        type: 'button',
        x: bx,
        y: cy,
        text: edtTxt,
        disabled: Boolean(m.busy),
        onActivate: () => {
          m.view = 'form';
          m.form = makeFormFromServer(srv, localDescription(state, srv.name));
          m.error = '';
          delete testResults.__form__;
          draw();
          setTimeout(() => frame.focus('mcpf-name'), 0);
        },
      });
      bx += textWidth(edtTxt) + 1;

      listItems.push({
        id: `mcp-del-${srv.name}`,
        type: 'button',
        x: bx,
        y: cy,
        text: delTxt,
        disabled: Boolean(m.busy),
        intent: 'danger',
        onActivate: async () => {
          if (m.busy) return;
          m.busy = true;
          m.error = '';
          draw();
          try {
            const owner = state.me.owner;
            const list = await native.deleteMcpServer(srv.name);
            await queueDescription(state, ctx.api, owner, srv.name, '');
            delete testResults[srv.name];
            applyServerList(list);
            showNotice(`мсп "${srv.name}" удалён`);
          } catch (err) {
            m.error = err?.message || String(err);
          } finally {
            m.busy = false;
            draw();
          }
        },
      });
      cy += 1;

      const tr = testResults[srv.name];
      if (tr) {
        const lines = wrapWords(tr.text, Math.max(12, contentW - 4));
        for (let i = 0; i < Math.min(2, lines.length); i++) {
          listItems.push({
            id: `mcp-res-${srv.name}-${i}`,
            type: 'text',
            x: 3,
            y: cy + i,
            width: contentW - 4,
            text: lines[i],
            color: tr.testing ? PALETTE.muted : tr.ok ? PALETTE.green : PALETTE.amber,
          });
        }
        cy += Math.min(2, lines.length);
      }

      cy += 1; // spacer between cards
    }
  }

  section('mcp-plugins-heading', 'мсп плагинов');
  const plugins = ctx.pluginRuntime?.getLocalMcpPlugins?.() || [];
  if (!plugins.length) line('mcp-plugins-empty', 'нет активных мсп плагинов');
  for (const plugin of plugins) {
    const { id, name, sha256 } = plugin;
    const confirming = m.removePlugin?.id === id && m.removePlugin.sha256 === sha256;
    for (const srv of plugin.servers) {
      const title = srv.name === name ? srv.name : srv.name + ' · ' + name;
      line(`mcp-plugin-${id}-${srv.name}`, '• ' + title, 1);
      const description = shortDescription(srv.description);
      if (description) line(`mcp-plugin-desc-${id}-${srv.name}`, description);
    }
    if (confirming) {
      line('mcp-remove-question', 'удалить плагин с этого устройства?');
      actions([{
        id: 'mcp-plugin-cancel', text: '[отмена]',
        onActivate: () => { m.removePlugin = null; draw(); },
      }, {
        id: 'mcp-plugin-confirm', text: '[удалить]', intent: 'danger',
        onActivate: () => runAction(async () => {
          m.removePlugin = null;
          await ctx.pluginRuntime.removeLocal(id);
        }),
      }]);
    } else {
      actions([{
        id: 'mcp-plugin-disable-' + id, text: '[выключить плагин]',
        onActivate: () => runAction(() => ctx.pluginRuntime.setEnabled(id, false)),
      }, {
        id: 'mcp-plugin-remove-' + id, text: '[удалить плагин]', intent: 'danger',
        onActivate: () => { m.removePlugin = { id, sha256 }; draw(); },
      }]);
    }
  }

  const pcOnline = Boolean(state.pcMount?.deviceId);
  const subTxt = servers.length > 0 && !pcOnline
    ? 'подключение к пк…'
    : `локальных мсп: ${servers.length} · ${devLabel}`;

  const backToPickerTxt = '[← к выбору]';
  const addX = 2;
  const dot1X = addX + textWidth(addTxt);
  const pasteX = dot1X + 3;
  const dot2X = pasteX + textWidth(pasteTxt);
  const fileBtnX = dot2X + 3;
  const backBtnX = w - textWidth(backToPickerTxt) - 2;
  const showBackBtn = Boolean(m.returnToModal) && backBtnX > fileBtnX + textWidth(fileTxt) + 2;

  const modalItems = [
    {
      id: 'mcp-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: 'подключенные мсп',
      color: PALETTE.muted,
    },
    { ...closeBtnFn('mcp-close', w, closeModal), x: Math.max(2, w - 5), y: 0, disabled: Boolean(m.busy) },
    {
      id: 'mcp-sub',
      type: 'text',
      x: 3,
      y: 1,
      width: innerW,
      text: fitText(subTxt, innerW, true),
      color: servers.length > 0 && !pcOnline ? PALETTE.amber : PALETTE.muted,
    },
    {
      id: 'mcp-scroll',
      type: 'scroll',
      x: 2,
      y: 2,
      width: w - 2,
      height: scrollH,
      label: 'список мсп',
      contentRows: Math.max(scrollH, cy + 1),
      items: listItems,
    },
    {
      id: 'mcp-add',
      type: 'button',
      x: addX,
      y: h - 1,
      bg: PALETTE.background,
      text: addTxt,
      disabled: Boolean(m.busy),
      onActivate: () => {
        m.view = 'form';
        m.form = makeEmptyForm();
        m.error = '';
        delete testResults.__form__;
        draw();
        setTimeout(() => frame.focus('mcpf-name'), 0);
      },
    },
    {
      id: 'mcp-dot-1',
      type: 'text',
      x: dot1X,
      y: h - 1,
      width: 3,
      text: ' · ',
      color: PALETTE.muted,
      bg: PALETTE.background,
    },
    {
      id: 'mcp-paste',
      type: 'button',
      x: pasteX,
      y: h - 1,
      bg: PALETTE.background,
      text: pasteTxt,
      disabled: Boolean(m.busy),
      onActivate: () => {
        m.view = 'import';
        m.jsonText = '';
        m.error = '';
        draw();
        setTimeout(() => frame.focus('mcpi-ta'), 0);
      },
    },
    {
      id: 'mcp-dot-2',
      type: 'text',
      x: dot2X,
      y: h - 1,
      width: 3,
      text: ' · ',
      color: PALETTE.muted,
      bg: PALETTE.background,
    },
    {
      id: 'mcp-file',
      type: 'button',
      x: fileBtnX,
      y: h - 1,
      bg: PALETTE.background,
      text: fileTxt,
      disabled: Boolean(m.busy),
      label: 'открыть файл mcp.json на пк',
      onActivate: async () => {
        try {
          await native.openMcpConfigFile?.();
          showNotice('открыт mcp.json');
          if (typeof refreshLocalMcps === 'function') {
            setTimeout(() => refreshLocalMcps(), 1200);
          }
        } catch (err) {
          m.error = err?.message || String(err);
          draw();
        }
      },
    },
  ];

  if (showBackBtn) {
    modalItems.push({
      id: 'mcp-back-picker',
      type: 'button',
      x: backBtnX,
      y: h - 1,
      bg: PALETTE.background,
      text: backToPickerTxt,
      disabled: Boolean(m.busy),
      onActivate: closeModal,
    });
  }

  if (m.error) {
    modalItems.push({
      id: 'mcp-err',
      type: 'text',
      x: 3,
      y: h - 2,
      width: innerW,
      text: fitText(m.error, innerW, true),
      color: PALETTE.negative,
    });
  }

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: 'подключенные мсп',
    onDismiss: closeModal,
    items: modalItems,
  };
}
