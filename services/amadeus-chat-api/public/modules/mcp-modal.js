import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { mcpDescription, shortDescription } from './mcp-descriptions.js?v=1.0.3';
import { localDescription, queueDescription } from './mcp-description-sync.js';
import { PALETTE } from './constants.js';
import { findWorkspaceDevice, numberDevices, pcDisplayName } from './workspace.js';
import { actionButton } from './ui-actions.js';

export const BUILTIN_AMADEUS_BINDING_ID = 'amadeus';
export const BUILTIN_AMADEUS_MCPS = [
  { name: 'plugins', transport: 'штатный' },
  { name: 'clients', transport: 'штатный' },
  { name: 'pages', transport: 'штатный' },
  { name: 'mcp', transport: 'штатный' },
];
export const MCP_AGENT_PROMPT =
  'для подключения и настройки локального MCP-сервера на ПК запроси штатный MCP `mcp` (через `request_mcp`, если ещё не подключён), вызови `read_mcp_guide` и настрой нужный сервер с проверкой через `test_local_mcp` и `reload_chat_mcps`.';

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
  if (!items.length) return maxW >= 16 ? '[мсп этого чата]' : '[мсп]';
  const names = items.map((it) => it.name);
  const joined = names.join(', ');
  if (maxW >= 24) {
    return `[мсп этого чата:${fitTextFn(joined, Math.max(4, maxW - 17), true)}]`;
  }
  return `[мсп:${fitTextFn(joined, Math.max(4, maxW - 6), true)}]`;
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
  const disabledBuiltins = new Set(
    Array.isArray(state.me?.disabledBuiltinMcps)
      ? state.me.disabledBuiltinMcps.map((n) => String(n || '').trim().toLowerCase())
      : []
  );
  const amadeusSource = {
    bindingId: BUILTIN_AMADEUS_BINDING_ID,
    deviceId: '',
    label: 'Amadeus',
    online: true,
    mcpOnline: true,
    isBuiltin: true,
    mcps: BUILTIN_AMADEUS_MCPS.filter((srv) => !disabledBuiltins.has(srv.name)).map((srv) => ({
      name: srv.name,
      transport: srv.transport,
    })),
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
      title: 'мсп этого чата',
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
        const forbidden = Boolean(activeDev.isBuiltin && disabledBuiltins.has(sel.name));
        mcpMap.set(sel.name, { name: sel.name, transport: '', unavailable: !forbidden, forbidden });
      }
    }

    const mcpEntries = [...mcpMap.values()].sort((a, b) => a.name.localeCompare(b.name));
    const rightScrollY = bodyTop + 2;
    const rightScrollH = Math.max(2, footDivY - rightScrollY);
    const rightItems = [];

    if (!mcpEntries.length) {
      const emptyMsg = activeDev.isBuiltin
        ? 'все штатные мсп запрещены в настройках.'
        : !online && !isThisMachine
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
          if (srv.forbidden && !checked) return;
          m.draftMcps = toggleMcpItem(
            m.draftMcps,
            { ...activeRef, name: srv.name },
            pcDevicesList
          );
          draw();
        };
        const description = mcpDescription({ ...activeRef, ...srv }, state.me?.mcpDescriptions);
        const suffix = srv.forbidden
          ? ' · запрещён'
          : srv.unavailable
            ? ' · недоступен'
            : ' · ' + (description === srv.name ? srv.transport : description);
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
              { text: ' · штатные мсп Amadeus', color: PALETTE.muted },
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
    label: 'мсп этого чата',
    onDismiss: dismiss,
    items,
  };
}

function resolveNumberedDevices(state) {
  const rawDevices = Array.isArray(state?.me?.devices) ? state.me.devices : [];
  const pairedDevices = Array.isArray(state?.me?.pairedDevices) ? state.me.pairedDevices : [];
  if (!rawDevices.length) return [];
  return rawDevices.some((d) => d?.number)
    ? rawDevices.map((d) => ({ ...d }))
    : numberDevices(rawDevices, pairedDevices);
}

function listConfigurableTargets(state, native) {
  const hasDesktopMcp = Boolean(native?.listMcpServers);
  const numbered = resolveNumberedDevices(state);
  const localDevLabel = String(state.pcMount?.deviceLabel || '').trim();
  const localDevice = hasDesktopMcp
    ? findWorkspaceDevice(
        {
          mode: 'pc',
          bindingId: state.pcMount?.bindingId,
          deviceId: state.pcMount?.deviceId,
          deviceLabel: localDevLabel,
        },
        numbered
      )
    : null;

  const targets = [];
  const seenKeys = new Set();

  if (hasDesktopMcp) {
    const key =
      localDevice?.bindingId ||
      state.pcMount?.bindingId ||
      localDevice?.deviceId ||
      state.pcMount?.deviceId ||
      '__local__';
    seenKeys.add(key);
    targets.push({
      isLocal: true,
      deviceKey: key,
      tag: localDevice?.number ? `пк${localDevice.number}` : 'этот пк',
      label: localDevLabel || localDevice?.label || 'этот пк',
      bindingId: localDevice?.bindingId || state.pcMount?.bindingId || '',
      deviceId: localDevice?.deviceId || state.pcMount?.deviceId || '',
    });
  }

  for (const dev of numbered) {
    if (localDevice && dev === localDevice) continue;
    if (!dev.adminBridgeOnline) continue;
    const key = dev.bindingId || dev.deviceId || dev.label;
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    targets.push({
      isLocal: false,
      deviceKey: key,
      tag: dev.number ? `пк${dev.number}` : (dev.label || 'пк').toLowerCase(),
      label: dev.label || 'пк',
      bindingId: dev.bindingId || '',
      deviceId: dev.deviceId || '',
    });
  }

  const bridges = Array.isArray(state.me?.mcpAdminBridges) ? state.me.mcpAdminBridges : [];
  for (const b of bridges) {
    if (hasDesktopMcp && b.clientId && state.clientId && b.clientId === state.clientId) continue;
    const key = b.bindingId || b.deviceId || b.clientId;
    if (!key || seenKeys.has(key)) continue;
    if (
      targets.some(
        (t) =>
          (b.bindingId && t.bindingId && t.bindingId === b.bindingId) ||
          (b.deviceId && t.deviceId && t.deviceId === b.deviceId)
      )
    ) {
      continue;
    }
    seenKeys.add(key);
    targets.push({
      isLocal: false,
      deviceKey: key,
      tag: (b.deviceLabel || 'пк').toLowerCase(),
      label: b.deviceLabel || 'пк',
      bindingId: b.bindingId || '',
      deviceId: b.deviceId || '',
      clientId: b.clientId || '',
    });
  }

  return { targets, numbered, localDevice, localDevLabel };
}

async function callRemoteMcpManage(api, payload) {
  if (typeof api !== 'function') {
    throw new Error('api недоступен');
  }
  return api('/app/api/mcp-admin/manage', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

function buildMcpAddMenuModal(ctx, m, closeBtnFn) {
  const { state, frame, draw, showNotice, getNative, refreshLocalMcps, copyTextToClipboard } = ctx;
  const native = getNative?.();
  const hasDesktopMcp = Boolean(native?.listMcpServers);
  const { targets } = listConfigurableTargets(state, native);
  const canConfigure = targets.length > 0;
  const defaultTarget = targets[0] || null;

  const back = () => {
    state.modal = m.returnToModal || null;
    draw?.();
  };

  const copyPrompt = () => {
    if (typeof copyTextToClipboard === 'function') {
      copyTextToClipboard(MCP_AGENT_PROMPT);
    } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(MCP_AGENT_PROMPT).catch(() => {});
    }
    showNotice?.('промпт для агента скопирован');
    back();
  };

  const openFields = () => {
    if (!canConfigure) return;
    state.modal = {
      kind: 'mcp-manager',
      view: 'form',
      targetDevice: defaultTarget?.deviceKey || '',
      form: makeEmptyForm(),
      testResults: {},
      returnToModal: m.returnToModal || null,
    };
    draw?.();
    setTimeout(() => frame?.focus?.('mcpf-name'), 0);
  };

  const openJson = () => {
    if (!canConfigure) return;
    state.modal = {
      kind: 'mcp-manager',
      view: 'import',
      targetDevice: defaultTarget?.deviceKey || '',
      jsonText: '',
      testResults: {},
      returnToModal: m.returnToModal || null,
    };
    draw?.();
    setTimeout(() => frame?.focus?.('mcpi-ta'), 0);
  };

  const openFile = async () => {
    if (!canConfigure) return;
    if (hasDesktopMcp && native?.openMcpConfigFile) {
      try {
        await native.openMcpConfigFile();
        showNotice?.('открыт mcp.json');
        if (typeof refreshLocalMcps === 'function') {
          setTimeout(() => refreshLocalMcps(), 1200);
        }
        back();
      } catch (err) {
        showNotice?.(err?.message || String(err));
        draw?.();
      }
      return;
    }
    // Remote client (phone / web): open full mcp.json editor loaded from the online PC
    const nextModal = {
      kind: 'mcp-manager',
      view: 'import',
      targetDevice: defaultTarget?.deviceKey || '',
      jsonText: '',
      testResults: {},
      busy: true,
      returnToModal: m.returnToModal || null,
    };
    state.modal = nextModal;
    draw?.();
    try {
      const res = await callRemoteMcpManage(ctx.api, {
        op: 'export_json',
        device: defaultTarget?.deviceKey || '',
      });
      if (state.modal === nextModal) {
        nextModal.jsonText = typeof res?.json === 'string' ? res.json : '';
        nextModal.error = '';
      }
    } catch (err) {
      if (state.modal === nextModal) {
        nextModal.error = err?.message || String(err);
      }
    } finally {
      if (state.modal === nextModal) {
        nextModal.busy = false;
        draw?.();
        setTimeout(() => frame?.focus?.('mcpi-ta'), 0);
      }
    }
  };

  const btns = [
    { id: 'mcp-add-fields', raw: 'раздельные поля', disabled: !canConfigure, onActivate: openFields },
    { id: 'mcp-add-json', raw: 'вставить json', disabled: !canConfigure, onActivate: openJson },
    { id: 'mcp-add-file', raw: 'найти полный mcp.json', disabled: !canConfigure, onActivate: openFile },
    { id: 'mcp-add-prompt', raw: 'скопировать промпт для агента', disabled: false, onActivate: copyPrompt },
  ];

  const maxW = Math.max(24, (state.cols || 80) - 4);
  const padX = 2;
  const col1Ideal = Math.max(textWidth(`[${btns[0].raw}]`), textWidth(`[${btns[2].raw}]`));
  const col2Ideal = Math.max(textWidth(`[${btns[1].raw}]`), textWidth(`[${btns[3].raw}]`));
  const twoCol = maxW >= 40;

  const fitBtn = (raw, maxBtnW) => `[${fitText(raw, Math.max(4, maxBtnW - 2), true)}]`;

  let w;
  let h;
  const items = [];

  if (twoCol) {
    const gap = maxW >= padX * 2 + col1Ideal + 2 + col2Ideal ? 2 : 1;
    w = Math.min(maxW, padX * 2 + col1Ideal + gap + col2Ideal);
    const innerW = Math.max(12, w - padX * 2);
    const availCols = Math.max(10, innerW - gap);
    const col1W = col1Ideal + col2Ideal <= availCols
      ? col1Ideal
      : Math.max(8, Math.floor((availCols * col1Ideal) / (col1Ideal + col2Ideal)));
    const col2W = Math.max(8, availCols - col1W);
    const col2X = padX + col1W + gap;
    h = 4;

    items.push(
      {
        id: 'mcp-add-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: fitText('ручное добавление', Math.max(8, w - 8), true),
        color: PALETTE.muted,
      },
      closeBtnFn('mcp-add-close', w, back),
      {
        id: btns[0].id,
        type: 'button',
        x: padX,
        y: 1,
        text: fitBtn(btns[0].raw, col1W),
        label: btns[0].raw,
        disabled: btns[0].disabled,
        onActivate: btns[0].onActivate,
      },
      {
        id: btns[1].id,
        type: 'button',
        x: col2X,
        y: 1,
        text: fitBtn(btns[1].raw, col2W),
        label: btns[1].raw,
        disabled: btns[1].disabled,
        onActivate: btns[1].onActivate,
      },
      {
        id: btns[2].id,
        type: 'button',
        x: padX,
        y: 2,
        text: fitBtn(btns[2].raw, col1W),
        label: btns[2].raw,
        disabled: btns[2].disabled,
        onActivate: btns[2].onActivate,
      },
      {
        id: btns[3].id,
        type: 'button',
        x: col2X,
        y: 2,
        text: fitBtn(btns[3].raw, col2W),
        label: btns[3].raw,
        disabled: btns[3].disabled,
        onActivate: btns[3].onActivate,
      }
    );
  } else {
    const longest = Math.max(...btns.map((b) => textWidth(`[${b.raw}]`)));
    w = Math.max(24, Math.min(maxW, padX * 2 + longest));
    const innerW = Math.max(10, w - padX * 2);
    h = 6;
    items.push(
      {
        id: 'mcp-add-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: fitText('ручное добавление', Math.max(8, w - 8), true),
        color: PALETTE.muted,
      },
      closeBtnFn('mcp-add-close', w, back)
    );
    btns.forEach((b, idx) => {
      items.push({
        id: b.id,
        type: 'button',
        x: padX,
        y: 1 + idx,
        text: fitBtn(b.raw, innerW),
        label: b.raw,
        disabled: b.disabled,
        onActivate: b.onActivate,
      });
    });
  }

  const x = Math.max(0, Math.floor(((state.cols || w) - w) / 2));
  const y = Math.max(1, Math.floor(((state.rows || h) - h) / 2));
  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: 'ручное добавление мсп',
    onDismiss: back,
    items,
  };
}

export function buildMcpSettingsContent(ctx, { viewportW, modal, returnToModal = null } = {}) {
  const { state, frame, draw, showNotice, getNative, refreshMe, refreshLocalMcps } = ctx;
  const native = getNative?.();
  const hasDesktopMcp = Boolean(native?.listMcpServers);
  const servers = hasDesktopMcp && Array.isArray(state.localMcps) ? state.localMcps : [];
  const testResults = modal.testResults || (modal.testResults = {});

  const x0 = viewportW <= 24 ? 1 : 2;
  const innerW = Math.max(14, viewportW - x0 * 2);
  const items = [];
  let cy = 0;

  const applyServerList = (list) => {
    state.localMcps = Array.isArray(list) ? list : [];
    draw?.();
  };

  const runTest = async (cfg, resultKey) => {
    if (modal.busy || !native?.testMcpServer) return;
    modal.busy = true;
    modal.error = '';
    testResults[resultKey] = { testing: true, text: 'проверка подключения…' };
    draw?.();
    try {
      const res = await native.testMcpServer(cfg);
      testResults[resultKey] = formatTestSummary(res);
    } catch (err) {
      testResults[resultKey] = { ok: false, text: '✗ ' + (err?.message || String(err)) };
    } finally {
      modal.busy = false;
      draw?.();
    }
  };

  const runRemoteTest = async (devKey, name, resultKey) => {
    if (modal.busy) return;
    modal.busy = true;
    modal.error = '';
    testResults[resultKey] = { testing: true, text: 'проверка подключения…' };
    draw?.();
    try {
      const res = await callRemoteMcpManage(ctx.api, { op: 'test', device: devKey, name });
      testResults[resultKey] = formatTestSummary(res);
    } catch (err) {
      testResults[resultKey] = { ok: false, text: '✗ ' + (err?.message || String(err)) };
    } finally {
      modal.busy = false;
      draw?.();
    }
  };

  const section = (id, title) => {
    if (cy > 0) cy++;
    const label = fitText(title, Math.max(6, innerW - 4), true);
    const prefix = `─ ${label} `;
    items.push({
      id,
      type: 'text',
      x: x0,
      y: cy++,
      width: innerW,
      color: PALETTE.muted,
      text: prefix + '─'.repeat(Math.max(0, innerW - textWidth(prefix))),
    });
  };

  const line = (id, text, indent = 2, color = null) => {
    const avail = Math.max(8, innerW - indent);
    items.push({
      id,
      type: 'text',
      x: x0 + indent,
      y: cy++,
      width: avail,
      text: fitText(text, avail, true),
      color: color || (indent === 0 ? PALETTE.foreground : PALETTE.muted),
    });
  };

  const wrappedLines = (idPrefix, text, indent = 2, color = PALETTE.muted, maxLines = 2) => {
    const avail = Math.max(8, innerW - indent);
    const lines = wrapWords(text, avail).slice(0, maxLines);
    lines.forEach((ln, idx) => {
      items.push({
        id: idx === 0 ? idPrefix : `${idPrefix}-${idx}`,
        type: 'text',
        x: x0 + indent,
        y: cy++,
        width: avail,
        text: ln,
        color,
      });
    });
  };

  const actions = (buttons) => {
    let bx = x0 + 2;
    const maxRight = x0 + innerW;
    for (const button of buttons) {
      const width = textWidth(button.text);
      if (bx > x0 + 2 && bx + width > maxRight) {
        cy++;
        bx = x0 + 2;
      }
      items.push({ type: 'button', x: bx, y: cy, disabled: Boolean(modal.busy), ...button });
      bx += width + 1;
    }
    cy += 2;
  };

  const runAction = async (action) => {
    if (modal.busy) return;
    modal.busy = true;
    modal.error = '';
    draw?.();
    try {
      await action();
    } catch (err) {
      modal.error = err?.message || String(err);
    } finally {
      modal.busy = false;
      draw?.();
    }
  };

  if (modal.error) {
    wrappedLines('mcp-err', modal.error, 0, PALETTE.negative, 2);
    cy++;
  }

  // ==================== 1. ЛОКАЛЬНЫЕ МСП (ТЕКУЩИЙ ПК + ДРУГИЕ УСТРОЙСТВА) ====================
  const { numbered, localDevice, localDevLabel } = listConfigurableTargets(state, native);

  if (hasDesktopMcp) {
    const localTag = localDevice?.number ? `пк${localDevice.number}` : 'этом пк';
    section('mcp-local-heading', `локальные мсп на ${localTag}`);
    const pcOnline = Boolean(state.pcMount?.deviceId || state.pcMount?.connected);
    const labelText = localDevLabel || localDevice?.label || 'этот пк';
    items.push({
      id: 'mcp-local-status',
      type: 'rich',
      x: x0,
      y: cy++,
      width: innerW,
      runs:
        servers.length > 0 && !pcOnline
          ? [{ text: fitText(`○ ${labelText} · подключение к пк…`, innerW, true), color: PALETTE.amber }]
          : [
              { text: pcOnline ? '● ' : '○ ', color: pcOnline ? PALETTE.green : PALETTE.dim },
              { text: fitText(`${labelText} · этот пк`, Math.max(6, innerW - 2), true), color: PALETTE.muted },
            ],
    });
    if (!servers.length) {
      line('mcp-empty', 'на этом пк нет локальных мсп', 2, PALETTE.muted);
    } else {
      for (const srv of servers) {
        const kindTag = srv.transport === 'http' ? 'http' : 'stdio';
        const offTag = srv.enabled === false ? ' · выкл' : '';
        const metaTag = ` · ${kindTag}${offTag}`;
        const displayName = fitText(srv.name, Math.max(6, innerW - 4 - textWidth(metaTag)), true);
        const detail =
          srv.transport === 'http'
            ? srv.url || ''
            : [srv.command, ...(srv.args || [])].filter(Boolean).join(' ');

        items.push(
          {
            id: `mcp-dot-${srv.name}`,
            type: 'text',
            x: x0,
            y: cy,
            width: 2,
            text: '•',
            color: PALETTE.muted,
          },
          {
            id: `mcp-name-${srv.name}`,
            type: 'text',
            x: x0 + 2,
            y: cy,
            width: textWidth(displayName),
            text: displayName,
            color: PALETTE.foreground,
          },
          {
            id: `mcp-kind-${srv.name}`,
            type: 'text',
            x: x0 + 2 + textWidth(displayName),
            y: cy,
            width: Math.max(1, innerW - 2 - textWidth(displayName)),
            text: fitText(metaTag, Math.max(1, innerW - 2 - textWidth(displayName)), true),
            color: PALETTE.dim,
          }
        );
        cy++;

        const description = localDescription(state, srv.name);
        if (description) {
          wrappedLines(`mcp-description-${srv.name}`, description, 2, PALETTE.muted, 2);
        }
        if (detail) {
          line(`mcp-det-${srv.name}`, detail, 2, PALETTE.dim);
        }

        const tstTxt = '[тест]';
        const edtTxt = '[ред.]';
        const delTxt = '[удалить]';
        let bx = x0 + 2;
        const maxRight = x0 + innerW;
        const pushCardBtn = (spec) => {
          const bw = textWidth(spec.text);
          if (bx > x0 + 2 && bx + bw > maxRight) {
            cy++;
            bx = x0 + 2;
          }
          items.push({ type: 'button', x: bx, y: cy, disabled: Boolean(modal.busy), ...spec });
          bx += bw + 1;
        };

        pushCardBtn({
          id: `mcp-tst-${srv.name}`,
          text: tstTxt,
          onActivate: () => runTest(srv, srv.name),
        });
        pushCardBtn({
          id: `mcp-edt-${srv.name}`,
          text: edtTxt,
          onActivate: () => {
            const nextForm = makeFormFromServer(srv, localDescription(state, srv.name));
            const localKey =
              localDevice?.bindingId || state.pcMount?.bindingId || localDevice?.deviceId || state.pcMount?.deviceId || '__local__';
            if (modal.kind === 'mcp-manager') {
              modal.view = 'form';
              modal.targetDevice = localKey;
              modal.form = nextForm;
              modal.error = '';
              delete testResults.__form__;
            } else {
              state.modal = {
                kind: 'mcp-manager',
                view: 'form',
                targetDevice: localKey,
                form: nextForm,
                testResults: {},
                returnToModal: modal,
              };
            }
            draw?.();
            setTimeout(() => frame?.focus?.('mcpf-name'), 0);
          },
        });
        pushCardBtn({
          id: `mcp-del-${srv.name}`,
          text: delTxt,
          intent: 'danger',
          onActivate: async () => {
            if (modal.busy) return;
            modal.busy = true;
            modal.error = '';
            draw?.();
            try {
              const owner = state.me?.owner;
              const list = await native.deleteMcpServer(srv.name);
              await queueDescription(state, ctx.api, owner, srv.name, '');
              delete testResults[srv.name];
              applyServerList(list);
              showNotice?.(`мсп "${srv.name}" удалён`);
            } catch (err) {
              modal.error = err?.message || String(err);
            } finally {
              modal.busy = false;
              draw?.();
            }
          },
        });
        cy++;

        const tr = testResults[srv.name];
        if (tr) {
          const lines = wrapWords(tr.text, Math.max(10, innerW - 2));
          for (let i = 0; i < Math.min(2, lines.length); i++) {
            items.push({
              id: `mcp-res-${srv.name}-${i}`,
              type: 'text',
              x: x0 + 2,
              y: cy++,
              width: innerW - 2,
              text: lines[i],
              color: tr.testing ? PALETTE.muted : tr.ok ? PALETTE.green : PALETTE.amber,
            });
          }
        }
        cy++;
      }
    }
  }

  const otherDevices = numbered.filter((d) => !localDevice || d !== localDevice);
  for (let di = 0; di < otherDevices.length; di++) {
    const dev = otherDevices[di];
    const devKey = dev.bindingId || dev.deviceId || `dev-${di}`;
    const devTag = dev.number ? `пк${dev.number}` : (dev.label || 'пк').toLowerCase();
    const online = Boolean(state.clientConnected && (dev.mcpOnline || dev.online || dev.adminBridgeOnline));
    const canManageRemote = Boolean(dev.adminBridgeOnline);
    const devMcps = Array.isArray(dev.mcps) ? dev.mcps : [];

    section(`mcp-dev-heading-${devKey}`, `локальные мсп на ${devTag}`);
    items.push({
      id: `mcp-dev-status-${devKey}`,
      type: 'rich',
      x: x0,
      y: cy++,
      width: innerW,
      runs: [
        { text: online ? '● ' : '○ ', color: online ? PALETTE.green : PALETTE.dim },
        {
          text: fitText(`${dev.label || devTag} · ${online ? 'онлайн' : 'офлайн'}`, Math.max(6, innerW - 2), true),
          color: PALETTE.muted,
        },
      ],
    });
    if (!devMcps.length) {
      line(
        `mcp-dev-empty-${devKey}`,
        online ? 'нет настроенных мсп' : 'офлайн · список мсп появится после подключения',
        2,
        PALETTE.dim
      );
    } else {
      for (const srv of devMcps) {
        if (!srv?.name) continue;
        const kindTag = srv.transport === 'http' ? 'http' : 'stdio';
        const metaTag = ` · ${kindTag}`;
        const displayName = fitText(srv.name, Math.max(6, innerW - 4 - textWidth(metaTag)), true);
        items.push(
          { id: `mcp-dev-dot-${devKey}-${srv.name}`, type: 'text', x: x0, y: cy, width: 2, text: '•', color: PALETTE.muted },
          { id: `mcp-dev-name-${devKey}-${srv.name}`, type: 'text', x: x0 + 2, y: cy, width: textWidth(displayName), text: displayName, color: PALETTE.foreground },
          { id: `mcp-dev-kind-${devKey}-${srv.name}`, type: 'text', x: x0 + 2 + textWidth(displayName), y: cy, width: Math.max(1, innerW - 2 - textWidth(displayName)), text: fitText(metaTag, Math.max(1, innerW - 2 - textWidth(displayName)), true), color: PALETTE.dim }
        );
        cy++;
        const desc = mcpDescription(
          { bindingId: dev.bindingId, deviceId: dev.deviceId, ...srv },
          state.me?.mcpDescriptions
        );
        if (desc && desc !== srv.name) {
          wrappedLines(`mcp-dev-desc-${devKey}-${srv.name}`, desc, 2, PALETTE.muted, 2);
        }
        if (canManageRemote) {
          const resKey = `${devKey}:${srv.name}`;
          let bx = x0 + 2;
          const maxRight = x0 + innerW;
          const pushRemoteBtn = (spec) => {
            const bw = textWidth(spec.text);
            if (bx > x0 + 2 && bx + bw > maxRight) {
              cy++;
              bx = x0 + 2;
            }
            items.push({ type: 'button', x: bx, y: cy, disabled: Boolean(modal.busy), ...spec });
            bx += bw + 1;
          };
          pushRemoteBtn({
            id: `mcp-dev-tst-${devKey}-${srv.name}`,
            text: '[тест]',
            onActivate: () => runRemoteTest(devKey, srv.name, resKey),
          });
          pushRemoteBtn({
            id: `mcp-dev-edt-${devKey}-${srv.name}`,
            text: '[ред.]',
            onActivate: () =>
              runAction(async () => {
                const res = await callRemoteMcpManage(ctx.api, { op: 'list', device: devKey });
                const full = (res?.servers || []).find((s) => s?.name === srv.name) || srv;
                const curDesc =
                  res?.mcpDescriptions?.[`${dev.bindingId || dev.deviceId}/${srv.name}`] ||
                  (desc !== srv.name ? desc : '');
                state.modal = {
                  kind: 'mcp-manager',
                  view: 'form',
                  targetDevice: devKey,
                  form: makeFormFromServer(full, curDesc),
                  testResults: {},
                  returnToModal: modal,
                };
                setTimeout(() => frame?.focus?.('mcpf-name'), 0);
              }),
          });
          pushRemoteBtn({
            id: `mcp-dev-del-${devKey}-${srv.name}`,
            text: '[удалить]',
            intent: 'danger',
            onActivate: () =>
              runAction(async () => {
                const res = await callRemoteMcpManage(ctx.api, { op: 'delete', device: devKey, name: srv.name });
                if (res?.mcpDescriptions && state.me) state.me.mcpDescriptions = res.mcpDescriptions;
                delete testResults[resKey];
                refreshMe?.(true);
                showNotice?.(`мсп "${srv.name}" удалён на ${devTag}`);
              }),
          });
          cy++;
          const tr = testResults[resKey];
          if (tr) {
            const lines = wrapWords(tr.text, Math.max(10, innerW - 2));
            for (let i = 0; i < Math.min(2, lines.length); i++) {
              items.push({
                id: `mcp-dev-res-${devKey}-${srv.name}-${i}`,
                type: 'text',
                x: x0 + 2,
                y: cy++,
                width: innerW - 2,
                text: lines[i],
                color: tr.testing ? PALETTE.muted : tr.ok ? PALETTE.green : PALETTE.amber,
              });
            }
          }
          cy++;
        }
      }
    }
  }

  if (!hasDesktopMcp && !otherDevices.length) {
    section('mcp-local-heading', 'локальные мсп');
    wrappedLines('mcp-empty', 'подключи десктоп-клиент Amadeus на пк, чтобы настраивать локальные мсп', 2, PALETTE.muted, 2);
  }

  // ==================== 2. ШТАТНЫЕ МСП AMADEUS ====================
  section('mcp-builtin-heading', 'штатные мсп Amadeus');
  const effectiveReturn = returnToModal || modal.returnToModal || null;
  const disabledBuiltins = new Set(
    Array.isArray(state.me?.disabledBuiltinMcps)
      ? state.me.disabledBuiltinMcps.map((n) => String(n || '').trim().toLowerCase())
      : []
  );
  for (const srv of BUILTIN_AMADEUS_MCPS) {
    const item = { name: srv.name, bindingId: BUILTIN_AMADEUS_BINDING_ID, builtin: true };
    const allowed = !disabledBuiltins.has(srv.name);
    line(
      'mcp-builtin-' + srv.name,
      allowed ? '• ' + srv.name : '• ' + srv.name + ' · запрещён',
      0,
      allowed ? PALETTE.foreground : PALETTE.dim
    );
    wrappedLines('mcp-builtin-desc-' + srv.name, mcpDescription(item), 2, PALETTE.muted, 2);
    actions([
      {
        id: 'mcp-builtin-toggle-' + srv.name,
        text: allowed ? '[запретить]' : '[разрешить]',
        label: `${allowed ? 'запретить' : 'разрешить'} ${srv.name}`,
        disabled: Boolean(modal.busy),
        onActivate: () =>
          runAction(async () => {
            const res = await ctx.api('/app/api/mcp-builtin-policy', {
              method: 'POST',
              body: JSON.stringify({ name: srv.name, allowed: !allowed }),
            });
            if (state.me && Array.isArray(res?.disabledBuiltinMcps)) {
              state.me.disabledBuiltinMcps = res.disabledBuiltinMcps;
            }
          }),
      },
    ]);
  }

  // ==================== 3. МСП ПЛАГИНОВ ====================
  section('mcp-plugins-heading', 'мсп плагинов');
  const plugins = ctx.pluginRuntime?.getLocalMcpPlugins?.() || [];
  if (!plugins.length) {
    line('mcp-plugins-empty', 'нет активных мсп плагинов', 2, PALETTE.muted);
  }
  for (const plugin of plugins) {
    const { id, name, sha256 } = plugin;
    const confirming = modal.removePlugin?.id === id && modal.removePlugin.sha256 === sha256;
    for (const srv of plugin.servers) {
      const title = srv.name === name ? srv.name : srv.name + ' · ' + name;
      line(`mcp-plugin-${id}-${srv.name}`, '• ' + title, 0, PALETTE.foreground);
      const description = shortDescription(srv.description);
      if (description) wrappedLines(`mcp-plugin-desc-${id}-${srv.name}`, description, 2, PALETTE.muted, 2);
    }
    if (confirming) {
      line('mcp-remove-question', 'удалить плагин с этого устройства?', 2, PALETTE.muted);
      actions([
        {
          id: 'mcp-plugin-cancel',
          text: '[отмена]',
          onActivate: () => {
            modal.removePlugin = null;
            draw?.();
          },
        },
        {
          id: 'mcp-plugin-confirm',
          text: '[удалить]',
          intent: 'danger',
          onActivate: () =>
            runAction(async () => {
              modal.removePlugin = null;
              await ctx.pluginRuntime.removeLocal(id);
            }),
        },
      ]);
    } else {
      actions([
        {
          id: 'mcp-plugin-disable-' + id,
          text: '[выключить плагин]',
          onActivate: () => runAction(() => ctx.pluginRuntime.setEnabled(id, false)),
        },
        {
          id: 'mcp-plugin-remove-' + id,
          text: '[удалить плагин]',
          intent: 'danger',
          onActivate: () => {
            modal.removePlugin = { id, sha256 };
            draw?.();
          },
        },
      ]);
    }
  }

  const footer = [
    {
      id: 'mcp-manual-add',
      text: '[ручное добавление]',
      label: 'ручное добавление мсп',
      disabled: Boolean(modal.busy),
      onActivate: () => {
        state.modal = { kind: 'mcp-add-menu', returnToModal: modal };
        draw?.();
      },
    },
  ];
  if (effectiveReturn) {
    footer.push({
      id: 'mcp-back-picker',
      text: '[← к выбору]',
      label: 'вернуться к выбору мсп',
      disabled: Boolean(modal.busy),
      onActivate: () => {
        if (modal.busy) return;
        state.modal = effectiveReturn;
        refreshMe?.(true);
        refreshLocalMcps?.();
        draw?.();
      },
    });
  }

  return { items, contentRows: Math.max(1, cy + 1), footer };
}

export function buildMcpModal(ctx, m, modalCloseBtn) {
  if (!m) return null;
  const closeBtnFn = typeof modalCloseBtn === 'function' ? modalCloseBtn : makeDefaultCloseBtn;
  if (m.kind === 'mcp-picker') return buildMcpPickerModal(ctx, m, closeBtnFn);
  if (m.kind === 'mcp-add-menu') return buildMcpAddMenuModal(ctx, m, closeBtnFn);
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

  const { targets } = listConfigurableTargets(state, native);
  const view = m.view || 'list';
  if ((view === 'form' || view === 'import') && !targets.length) {
    const naW = Math.max(26, Math.min(state.cols - 4, 52));
    const naLines = wrapWords('открой десктоп-приложение Amadeus на нужном пк, чтобы настраивать локальные мсп', Math.max(14, naW - 6));
    const naH = 5 + naLines.length;
    const naX = Math.floor((state.cols - naW) / 2);
    const naY = Math.max(1, Math.floor((state.rows - naH) / 2));
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x: naX,
      y: naY,
      width: naW,
      height: naH,
      label: 'мсп',
      onDismiss: closeModal,
      items: [
        { id: 'mcp-box', type: 'box', x: 0, y: 0, width: naW, height: naH, title: 'мсп', color: PALETTE.muted },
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

  const activeTarget = targets.find((t) => t.deviceKey === m.targetDevice) || targets[0] || null;
  if (activeTarget && !m.targetDevice) m.targetDevice = activeTarget.deviceKey;
  const testResults = m.testResults || (m.testResults = {});

  const applyServerList = (list) => {
    if (activeTarget?.isLocal) {
      state.localMcps = Array.isArray(list) ? list : [];
    }
    draw();
  };

  const runTest = async (cfg, resultKey) => {
    if (m.busy || !activeTarget) return;
    m.busy = true;
    m.error = '';
    testResults[resultKey] = { testing: true, text: 'проверка подключения…' };
    draw();
    try {
      const res = activeTarget.isLocal
        ? await native.testMcpServer(cfg)
        : await callRemoteMcpManage(ctx.api, { op: 'test', device: activeTarget.deviceKey, config: cfg });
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
      if (m.busy || !activeTarget) return;
      const description = shortDescription(form.description);
      if (form.description?.trim() && !description) {
        m.error = 'до 30 слов (240 симв.) или оставь поле пустым';
        draw();
        return;
      }
      const owner = state.me?.owner;
      const cfg = buildConfigFromForm(form);
      m.busy = true;
      m.error = '';
      draw();
      try {
        if (activeTarget.isLocal) {
          const list = await native.saveMcpServer(cfg, form.previousName || '');
          const synced = await queueDescription(state, ctx.api, owner, cfg.name, description, form.previousName);
          applyServerList(list);
          showNotice?.(synced ? `мсп "${cfg.name}" сохранён` : 'мсп сохранён · описание ждёт синхронизации');
        } else {
          const res = await callRemoteMcpManage(ctx.api, {
            op: 'save',
            device: activeTarget.deviceKey,
            config: cfg,
            previousName: form.previousName || '',
            description: description || '',
          });
          if (res?.mcpDescriptions && state.me) state.me.mcpDescriptions = res.mcpDescriptions;
          showNotice?.(`мсп "${cfg.name}" сохранён на ${activeTarget.tag}`);
        }
        if (m.returnToModal) {
          state.modal = m.returnToModal;
          refreshMe?.(true);
          refreshLocalMcps?.();
        } else {
          m.view = 'list';
          m.form = null;
          m.error = '';
        }
      } catch (err) {
        m.error = typeof err === 'string' ? err : err?.message || 'ошибка сохранения';
      } finally {
        m.busy = false;
        draw();
      }
    };

    const formItems = [];
    let cy = 0;

    if (activeTarget && (targets.length > 1 || !activeTarget.isLocal)) {
      const targetText = `${activeTarget.tag} · ${activeTarget.label}`;
      if (!isEdit && targets.length > 1) {
        const btnTxt = `[${fitText(targetText, Math.max(8, contentW - 8), true)}]`;
        formItems.push(
          { id: 'mcpf-pc-lbl', type: 'text', x: 1, y: cy, width: 4, text: 'пк:', color: PALETTE.dim },
          {
            id: 'mcpf-pc-menu',
            type: 'menu',
            compact: true,
            x: 5,
            y: cy,
            width: textWidth(btnTxt),
            text: btnTxt,
            label: 'выбор пк для мсп',
            options: targets.map((t) => ({
              text: (t.deviceKey === activeTarget.deviceKey ? '● ' : '  ') + `${t.tag} · ${t.label}`,
              selected: t.deviceKey === activeTarget.deviceKey,
              onActivate: () => {
                m.targetDevice = t.deviceKey;
                draw();
              },
            })),
          }
        );
      } else {
        formItems.push({
          id: 'mcpf-pc-lbl',
          type: 'text',
          x: 1,
          y: cy,
          width: contentW,
          text: fitText(`пк: ${targetText}`, contentW, true),
          color: PALETTE.muted,
        });
      }
      cy += 2;
    }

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
          if (m.returnToModal) {
            closeModal();
            return;
          }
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
    const showTargetRow = Boolean(activeTarget && (targets.length > 1 || !activeTarget.isLocal));
    const taY = showTargetRow ? 5 : 4;
    const taH = Math.max(5, h - (taY + 2) - (m.error ? 1 : 0));
    const submitImport = async () => {
      if (m.busy || !activeTarget) return;
      m.busy = true;
      m.error = '';
      draw();
      try {
        if (activeTarget.isLocal) {
          const list = await native.importMcpJson(m.jsonText || '');
          applyServerList(list);
          showNotice?.('мсп из json импортированы');
        } else {
          await callRemoteMcpManage(ctx.api, {
            op: 'import_json',
            device: activeTarget.deviceKey,
            json: m.jsonText || '',
          });
          showNotice?.(`мсп из json импортированы на ${activeTarget.tag}`);
        }
        if (m.returnToModal) {
          state.modal = m.returnToModal;
          refreshMe?.(true);
          refreshLocalMcps?.();
        } else {
          m.view = 'list';
          m.jsonText = '';
          m.error = '';
        }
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
          if (m.returnToModal) {
            closeModal();
            return;
          }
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
    ];

    if (showTargetRow) {
      const targetText = `${activeTarget.tag} · ${activeTarget.label}`;
      if (targets.length > 1) {
        const btnTxt = `[${fitText(targetText, Math.max(8, innerW - 6), true)}]`;
        items.push(
          { id: 'mcpi-pc-lbl', type: 'text', x: 3, y: 2, width: 4, text: 'пк:', color: PALETTE.dim },
          {
            id: 'mcpi-pc-menu',
            type: 'menu',
            compact: true,
            x: 7,
            y: 2,
            width: textWidth(btnTxt),
            text: btnTxt,
            label: 'выбор пк для импорта мсп',
            options: targets.map((t) => ({
              text: (t.deviceKey === activeTarget.deviceKey ? '● ' : '  ') + `${t.tag} · ${t.label}`,
              selected: t.deviceKey === activeTarget.deviceKey,
              onActivate: () => {
                m.targetDevice = t.deviceKey;
                draw();
              },
            })),
          }
        );
      } else {
        items.push({
          id: 'mcpi-pc-lbl',
          type: 'text',
          x: 3,
          y: 2,
          width: innerW,
          text: fitText(`пк: ${targetText}`, innerW, true),
          color: PALETTE.muted,
        });
      }
    }

    items.push(
      {
        id: 'mcpi-hint',
        type: 'text',
        x: 3,
        y: showTargetRow ? 3 : 2,
        width: innerW,
        text: fitText('формат claude/cursor: {"mcpServers": {"name": {"command": "...", "args": [...]}}}', innerW, true),
        color: PALETTE.muted,
      },
      {
        id: 'mcpi-ta',
        type: 'textarea',
        x: 3,
        y: taY,
        width: innerW,
        height: taH,
        noUnderline: true,
        value: m.jsonText || '',
        placeholder: '{\n  "mcpServers": {\n    "blender": { "command": "uvx", "args": ["blender-mcp"] }\n  }\n}',
        label: 'json конфиг мсп',
        onInput: (v) => { m.jsonText = v; if (m.error) { m.error = ''; draw(); } },
      }
    );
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
            if (activeTarget?.isLocal) {
              m.jsonText = await native.exportMcpJson();
            } else if (activeTarget) {
              const res = await callRemoteMcpManage(ctx.api, { op: 'export_json', device: activeTarget.deviceKey });
              m.jsonText = typeof res?.json === 'string' ? res.json : '';
            }
            m.error = '';
            draw();
            setTimeout(() => frame?.focus?.('mcpi-ta'), 0);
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
  const scrollH = Math.max(4, h - 2);
  const body = buildMcpSettingsContent(ctx, { viewportW: Math.max(14, w - 2), modal: m, returnToModal: m.returnToModal || null });
  const manualTxt = '[ручное добавление]';
  const backToPickerTxt = '[← к выбору]';
  const backBtnX = w - textWidth(backToPickerTxt) - 2;
  const showBackBtn = Boolean(m.returnToModal) && backBtnX > 2 + textWidth(manualTxt) + 2;

  const modalItems = [
    {
      id: 'mcp-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: 'мсп',
      color: PALETTE.muted,
    },
    { ...closeBtnFn('mcp-close', w, closeModal), x: Math.max(2, w - 5), y: 0, disabled: Boolean(m.busy) },
    {
      id: 'mcp-scroll',
      type: 'scroll',
      x: 1,
      y: 1,
      width: w - 1,
      height: scrollH,
      label: 'список мсп',
      contentRows: Math.max(scrollH, body.contentRows),
      items: body.items,
    },
    {
      id: 'mcp-manual-add',
      type: 'button',
      x: 2,
      y: h - 1,
      bg: PALETTE.background,
      text: manualTxt,
      label: 'ручное добавление мсп',
      disabled: Boolean(m.busy),
      onActivate: () => {
        state.modal = { kind: 'mcp-add-menu', returnToModal: m };
        draw();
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

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: 'мсп',
    onDismiss: closeModal,
    items: modalItems,
  };
}
