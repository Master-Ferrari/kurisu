import { fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { PALETTE } from './constants.js';
import { numberDevices } from './workspace.js';
import { actionButton } from './ui-actions.js';

export function createConsolePaneState() {
  return {
    devices: [],
    loading: false,
    notice: '',
    localDeviceId: '',
    requestEpoch: 0,
    inputText: '',
    inputClearFlag: false,
    favoritesOpen: false,
    session: null, // null | { device, target, label, status: 'pending' | 'ready' }
  };
}

export function buildConsoleDevices(onlineDevices, pairedDevices) {
  const pcOnline = [];
  const wsEntries = [];
  for (const d of onlineDevices || []) {
    if (!d) continue;
    if (d.kind === 'ws' || String(d.deviceId || '').startsWith('ws:')) {
      const wsId = String(d.wsId || String(d.deviceId || '').replace(/^ws:/, '')).trim();
      const numMatch = /^ws(\d+)$/i.exec(wsId);
      const number = Number.isInteger(d.number) && d.number > 0 ? d.number : (numMatch ? Number(numMatch[1]) : 0);
      wsEntries.push({
        kind: 'ws',
        wsId,
        deviceId: d.deviceId || (wsId ? `ws:${wsId}` : ''),
        number,
        label: String(d.label || d.name || wsId || 'среда').trim(),
        projects: Array.isArray(d.projects) ? d.projects.map(p => String(p || '').trim()).filter(Boolean) : [],
        online: d.online !== false,
      });
    } else {
      pcOnline.push(d);
    }
  }
  const onlineByBinding = new Map();
  for (const d of pcOnline) {
    if (d?.bindingId) onlineByBinding.set(d.bindingId, d);
  }
  const merged = [];
  const seen = new Set();
  for (const p of pairedDevices || []) {
    if (!p?.id || seen.has(p.id)) continue;
    seen.add(p.id);
    const on = onlineByBinding.get(p.id);
    merged.push({
      bindingId: p.id,
      deviceId: on?.deviceId || '',
      label: (on?.label && on.label !== 'ПК' ? on.label : p.label) || 'пк',
      folderName: on?.folderName || '',
      online: Boolean(on),
    });
  }
  for (const on of pcOnline) {
    if (!on?.bindingId || seen.has(on.bindingId)) continue;
    seen.add(on.bindingId);
    merged.push({
      bindingId: on.bindingId,
      deviceId: on.deviceId || '',
      label: on.label || 'пк',
      folderName: on.folderName || '',
      online: true,
    });
  }
  return [...numberDevices(merged, pairedDevices || []), ...wsEntries];
}

export function buildConsolePaneItems(ctx, pane, width, height, headerReserve = 0, headerInset = 0, sheet = null) {
  const { loadConsoleDevices, connectConsole, disconnectConsole, enableLocalConsole } = ctx;
  const cs = pane.console;
  const session = cs.session;
  const dividers = [2];
  if (sheet) dividers.push(sheet.dividerY);
  const bodyBottom = sheet ? sheet.dividerY : height - 1;
  const bodyH = Math.max(1, bodyBottom - 3);
  const items = [
    {
      id: 'console-box',
      type: 'box',
      x: 0,
      y: 0,
      width,
      height,
      dividers,
      color: PALETTE.line,
    },
  ];

  const yHdr = 1;
  const innerX = 2 + headerInset;
  const headerEnd = Math.max(innerX + 1, width - 2 - headerReserve);

  if (session) {
    const discLong = '[отключиться]';
    const discShort = '[откл.]';
    const discTxt = headerEnd - innerX >= textWidth(discLong) + 12 ? discLong : discShort;
    const discW = textWidth(discTxt);
    const discX = Math.max(innerX + 1, headerEnd - discW);

    const titleTxt = 'консоль';
    const titleW = Math.min(textWidth(titleTxt), Math.max(1, discX - innerX - 1));
    items.push({
      id: 'console-title',
      type: 'text',
      x: innerX,
      y: yHdr,
      width: titleW,
      text: titleTxt,
      color: PALETTE.foreground,
    });

    const subX = innerX + titleW;
    const subAvail = discX - subX - 1;
    if (subAvail > 3) {
      const subRaw = ` · ${session.label}${session.status === 'pending' ? ' · подключение…' : ''}`;
      items.push({
        id: 'console-session-label',
        type: 'text',
        x: subX,
        y: yHdr,
        width: subAvail,
        text: fitText(subRaw, subAvail, true),
        color: PALETTE.muted,
      });
    }

    items.push({
      id: 'console-disconnect',
      type: 'button',
      x: discX,
      y: yHdr,
      text: discTxt,
      label: 'отключиться',
      buttonSurface: 'header',
      intent: 'danger',
      onActivate: () => disconnectConsole(pane),
    });

    if (sheet) items.push(...sheet.items);
    return items;
  }

  // Picker mode
  const goApp = window.go?.main?.App;
  const canEnableLocal = Boolean(goApp?.EnableConsole) && !cs.localDeviceId;

  const titleTxt = 'консоль';
  const localTxt = '[подключить этот пк]';
  const localW = textWidth(localTxt);
  const availBtns = headerEnd - innerX - Math.max(8, textWidth(titleTxt) + 2);
  const refRoom = canEnableLocal && availBtns >= localW + 4
    ? Math.max(3, availBtns - localW - 1)
    : Math.max(3, availBtns);
  const refBtn = actionButton('refresh', {
    id: 'console-refresh',
    x: 0,
    y: yHdr,
    room: refRoom,
    onActivate: () => loadConsoleDevices(pane),
  });
  const refW = textWidth(refBtn.text);
  const refX = Math.max(innerX + 1, headerEnd - refW);
  refBtn.x = refX;
  refBtn.buttonSurface = 'header';

  let rightEdge = refX;
  let localInHeader = false;
  if (canEnableLocal && refX - (innerX + textWidth(titleTxt) + 2) >= localW + 1) {
    rightEdge = refX - localW - 1;
    localInHeader = true;
    items.push({
      id: 'console-enable-local',
      type: 'button',
      x: rightEdge,
      y: yHdr,
      text: localTxt,
      buttonSurface: 'header',
      onActivate: () => enableLocalConsole(pane),
    });
  }

  const titleW = Math.min(textWidth(titleTxt), Math.max(1, rightEdge - innerX - 1));
  items.push({
    id: 'console-title',
    type: 'text',
    x: innerX,
    y: yHdr,
    width: titleW,
    text: titleTxt,
    color: PALETTE.foreground,
  });

  const hintTxt = ' · выбери среду';
  const hintX = innerX + titleW;
  const hintAvail = rightEdge - hintX - 1;
  if (hintAvail >= textWidth(hintTxt)) {
    items.push({
      id: 'console-subtitle',
      type: 'text',
      x: hintX,
      y: yHdr,
      width: hintAvail,
      text: hintTxt,
      color: PALETTE.muted,
    });
  }

  items.push(refBtn);

  const scrollX = 1;
  const scrollY = 3;
  const scrollW = Math.max(1, width - 1);
  const innerW = Math.max(1, scrollW - 1);
  const scrollItems = [];
  let y = 1;

  if (canEnableLocal && !localInHeader) {
    const btnTxt = `[${fitText('подключить этот пк', Math.max(6, innerW - 6), true)}]`;
    scrollItems.push({
      id: 'console-enable-local-body',
      type: 'button',
      x: 2,
      y,
      text: btnTxt,
      onActivate: () => enableLocalConsole(pane),
    });
    y += 2;
  }

  if (cs.notice) {
    const lines = wrapWords(cs.notice, Math.max(8, innerW - 4));
    for (let i = 0; i < lines.length; i++) {
      scrollItems.push({
        id: `console-notice-${i}`,
        type: 'text',
        x: 2,
        y,
        width: Math.max(1, innerW - 4),
        text: lines[i],
        color: PALETTE.muted,
      });
      y += 1;
    }
    y += 1;
  }

  if (cs.loading && !cs.devices.length) {
    scrollItems.push({
      id: 'console-loading',
      type: 'text',
      x: 2,
      y,
      width: Math.max(1, innerW - 4),
      text: 'загрузка…',
      color: PALETTE.muted,
    });
    y += 2;
  } else if (!cs.devices.length) {
    scrollItems.push({
      id: 'console-empty',
      type: 'text',
      x: 2,
      y,
      width: Math.max(1, innerW - 4),
      text: 'нет доступных сред',
      color: PALETTE.dim,
    });
    y += 2;
  } else {
    const cardX = 1;
    const cardW = Math.max(16, innerW - 2);

    cs.devices.forEach((device, idx) => {
      const cardY = y;
      const isWs = device.kind === 'ws' || String(device.deviceId || '').startsWith('ws:');
      const cardBg = undefined;
      const innerCardW = Math.max(4, cardW - 4);

      if (isWs) {
        const wsTag = device.number ? 'ср' + device.number : (device.wsId || 'ср');
        const wsTitle = device.label && device.label.toLowerCase() !== wsTag.toLowerCase()
          ? `${wsTag} · ${device.label}`
          : wsTag;
        const projects = Array.isArray(device.projects) ? device.projects : [];
        const wsBtnSpecs = device.online
          ? [
              {
                id: `con-ws-home-${idx}`,
                raw: 'дом',
                label: 'домашняя папка',
                onActivate: () => connectConsole(pane, device.deviceId, 'home', wsTitle),
              },
              ...projects.map((proj, pi) => ({
                id: `con-ws-proj-${idx}-${pi}`,
                raw: proj,
                label: `проект ${proj}`,
                onActivate: () => connectConsole(pane, device.deviceId, 'project', `${wsTitle}/${proj}`, proj),
              })),
            ]
          : [];
        const placedBtns = [];
        let rowOff = 0;
        let curBtnX = 0;
        for (const spec of wsBtnSpecs) {
          const btnTxt = `[${fitText(spec.raw, Math.max(2, innerCardW - 2), true)}]`;
          const btnW = textWidth(btnTxt);
          if (curBtnX > 0 && curBtnX + 1 + btnW > innerCardW) {
            rowOff += 1;
            curBtnX = 0;
          }
          const xPos = curBtnX > 0 ? curBtnX + 1 : 0;
          placedBtns.push({ ...spec, text: btnTxt, x: cardX + 2 + xPos, y: cardY + 3 + rowOff });
          curBtnX = xPos + btnW;
        }
        const bodyRows = device.online ? Math.max(1, rowOff + 1) : 1;
        const cardH = 4 + bodyRows;

        scrollItems.push({
          id: `con-card-${idx}`,
          type: 'box',
          x: cardX,
          y: cardY,
          width: cardW,
          height: cardH,
          dividers: [2],
          color: device.online ? PALETTE.line : PALETTE.dim,
          bg: cardBg,
        });

        const stTxt = device.online ? '● онлайн' : '○ не в сети';
        const stW = textWidth(stTxt);
        const stX = Math.max(cardX + 2, cardX + cardW - 2 - stW);
        scrollItems.push({
          id: `con-st-${idx}`,
          type: 'text',
          x: stX,
          y: cardY + 1,
          width: stW,
          text: stTxt,
          color: device.online ? PALETTE.green : PALETTE.dim,
          bg: cardBg,
        });

        const leftMax = Math.max(1, stX - (cardX + 2) - 1);
        let curX = cardX + 2;
        const tagFit = fitText(wsTag, leftMax, true);
        const tagW = textWidth(tagFit);
        scrollItems.push({
          id: `con-num-${idx}`,
          type: 'text',
          x: curX,
          y: cardY + 1,
          width: tagW,
          text: tagFit,
          color: device.online ? PALETTE.foreground : PALETTE.muted,
          bg: cardBg,
        });
        curX += tagW;

        const meta = device.label && device.label.toLowerCase() !== wsTag.toLowerCase()
          ? ' · ' + device.label
          : '';
        const metaAvail = stX - curX - 1;
        if (meta && metaAvail > 2) {
          scrollItems.push({
            id: `con-meta-${idx}`,
            type: 'text',
            x: curX,
            y: cardY + 1,
            width: metaAvail,
            text: fitText(meta, metaAvail, true),
            color: PALETTE.muted,
            bg: cardBg,
          });
        }

        if (!device.online) {
          scrollItems.push({
            id: `con-off-${idx}`,
            type: 'text',
            x: cardX + 2,
            y: cardY + 3,
            width: innerCardW,
            text: fitText('среда не в сети', innerCardW, true),
            color: PALETTE.dim,
            bg: cardBg,
          });
        } else {
          for (const btn of placedBtns) {
            scrollItems.push({
              id: btn.id,
              type: 'button',
              x: btn.x,
              y: btn.y,
              text: btn.text,
              label: btn.label,
              bg: cardBg,
              onActivate: btn.onActivate,
            });
          }
        }

        y = cardY + cardH + 1;
        return;
      }

      const pcTag = 'пк' + device.number;
      const cardH = !device.online ? 5 : 6;

      scrollItems.push({
        id: `con-card-${idx}`,
        type: 'box',
        x: cardX,
        y: cardY,
        width: cardW,
        height: cardH,
        dividers: [2],
        color: device.online ? PALETTE.line : PALETTE.dim,
        bg: cardBg,
      });

      const stTxt = device.online ? '● онлайн' : '○ офлайн';
      const stW = textWidth(stTxt);
      const stX = Math.max(cardX + 2, cardX + cardW - 2 - stW);
      scrollItems.push({
        id: `con-st-${idx}`,
        type: 'text',
        x: stX,
        y: cardY + 1,
        width: stW,
        text: stTxt,
        color: device.online ? PALETTE.green : PALETTE.dim,
        bg: cardBg,
      });

      const leftMax = Math.max(1, stX - (cardX + 2) - 1);
      let curX = cardX + 2;
      const tagFit = fitText(pcTag, leftMax, true);
      const tagW = textWidth(tagFit);
      scrollItems.push({
        id: `con-num-${idx}`,
        type: 'text',
        x: curX,
        y: cardY + 1,
        width: tagW,
        text: tagFit,
        color: device.online ? PALETTE.foreground : PALETTE.muted,
        bg: cardBg,
      });
      curX += tagW;

      let meta = '';
      if (device.label && device.label.toLowerCase() !== pcTag) {
        meta += ' · ' + device.label;
      }
      if (cs.localDeviceId && device.deviceId && device.deviceId === cs.localDeviceId) {
        meta += ' · этот пк';
      }
      const metaAvail = stX - curX - 1;
      if (meta && metaAvail > 2) {
        scrollItems.push({
          id: `con-meta-${idx}`,
          type: 'text',
          x: curX,
          y: cardY + 1,
          width: metaAvail,
          text: fitText(meta, metaAvail, true),
          color: PALETTE.muted,
          bg: cardBg,
        });
      }

      if (!device.online) {
        scrollItems.push({
          id: `con-off-${idx}`,
          type: 'text',
          x: cardX + 2,
          y: cardY + 3,
          width: innerCardW,
          text: fitText('пк не в сети', innerCardW, true),
          color: PALETTE.dim,
          bg: cardBg,
        });
      } else {
        const pcTitle = device.label && device.label.toLowerCase() !== pcTag
          ? `${pcTag} · ${device.label}`
          : pcTag;
        if (device.folderName) {
          const btnTxt = `[${fitText(device.folderName, Math.max(2, innerCardW - 2), true)}]`;
          scrollItems.push({
            id: `con-proj-${idx}`,
            type: 'button',
            x: cardX + 2,
            y: cardY + 3,
            text: btnTxt,
            bg: cardBg,
            onActivate: () => connectConsole(pane, device.deviceId, 'project', pcTitle),
          });
        } else {
          scrollItems.push({
            id: `con-noproj-${idx}`,
            type: 'text',
            x: cardX + 2,
            y: cardY + 3,
            width: innerCardW,
            text: fitText('папка не выбрана', innerCardW, true),
            color: PALETTE.dim,
            bg: cardBg,
          });
        }

        const homeTxt = `[${fitText('домашняя директория', Math.max(2, innerCardW - 2), true)}]`;
        scrollItems.push({
          id: `con-home-${idx}`,
          type: 'button',
          x: cardX + 2,
          y: cardY + 4,
          text: homeTxt,
          bg: cardBg,
          onActivate: () => connectConsole(pane, device.deviceId, 'home', pcTitle),
        });
      }

      y = cardY + cardH + 1;
    });
  }

  items.push({
    id: 'console-scroll',
    type: 'scroll',
    x: scrollX,
    y: scrollY,
    width: scrollW,
    height: bodyH,
    label: 'выбор среды консоли',
    contentRows: Math.max(bodyH, y),
    items: scrollItems,
  });

  if (sheet) items.push(...sheet.items);
  return items;
}
