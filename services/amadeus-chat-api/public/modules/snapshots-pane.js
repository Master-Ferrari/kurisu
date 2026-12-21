import { hasCustomWebLinkOpener, openWebLink, openWebLinkExternal } from './web-links.js';
import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { actionButton } from './ui-actions.js';

export function formatDeleteSnapshotsWarning(snapshotCount) {
  const n = Math.max(0, Math.floor(Number(snapshotCount || 0)));
  return n > 0 ? `вместе с чатом исчезнут его снапшоты: ${n}` : '';
}

function formatSnapshotTime(ts) {
  const n = Number(ts || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${dd}.${mm}.${yyyy} ${hh}:${mi}`;
}

export function createSnapshotsPane({
  api,
  draw,
  copyTextToClipboard,
  showNotice,
  getOwner,
  selectSession,
  getSessions,
  refreshSessions,
}) {
  let owner = null;
  let itemsList = [];
  let busy = false;
  let updatingId = '';
  let error = '';
  let confirmId = '';

  async function refresh() {
    if (busy) return;
    const account = getOwner();
    if (owner !== account) {
      itemsList = [];
      confirmId = '';
    }
    owner = account;
    busy = true;
    error = '';
    draw();
    try {
      const res = await api('/app/api/snapshots');
      itemsList = Array.isArray(res?.snapshots) ? res.snapshots : [];
    } catch (err) {
      error = err?.message || 'не удалось загрузить снапшоты';
      showNotice(error);
    } finally {
      busy = false;
      draw();
    }
  }

  async function update(snap) {
    if (busy || !snap?.id) return;
    busy = true;
    updatingId = snap.id;
    confirmId = '';
    error = '';
    draw();
    try {
      const res = await api('/app/api/snapshots/update', {
        method: 'POST',
        body: JSON.stringify({ id: snap.id }),
      });
      const updated = res?.snapshot;
      if (updated) {
        itemsList = [updated, ...itemsList.filter((item) => item.id !== snap.id)];
      }
      showNotice('снапшот обновлён');
      refreshSessions?.().catch(() => {});
    } catch (err) {
      error = err?.message || 'не удалось обновить снапшот';
      showNotice(error);
    } finally {
      busy = false;
      updatingId = '';
      draw();
    }
  }

  async function revoke(snap) {
    if (busy || !snap?.id) return;
    busy = true;
    confirmId = '';
    error = '';
    draw();
    try {
      await api('/app/api/snapshots/revoke', {
        method: 'POST',
        body: JSON.stringify({ id: snap.id }),
      });
      itemsList = itemsList.filter((item) => item.id !== snap.id);
      showNotice('снапшот отозван');
      refreshSessions?.().catch(() => {});
    } catch (err) {
      error = err?.message || 'не удалось отозвать снапшот';
      showNotice(error);
    } finally {
      busy = false;
      draw();
    }
  }

  function build(width, height, reserve = 0, inset = 0, sheet = null) {
    const body = [];
    const w = Math.max(10, width - 4);
    let y = 0;
    let x = 0;

    function line(value, color = PALETTE.muted) {
      if (x) {
        y++;
        x = 0;
      }
      for (const text of wrapWords(value, w)) {
        body.push({ id: `sn-line-${y}`, type: 'text', x: 0, y: y++, width: w, text, color });
      }
    }

    function button(idSuffix, label, onActivate, intent) {
      const text = `[${label}]`;
      if (x && x + textWidth(text) > w) {
        x = 0;
        y++;
      }
      body.push({
        id: `sn-act-${idSuffix}`,
        type: 'button',
        text,
        x,
        y,
        ...(intent ? { intent } : {}),
        onActivate: () => !busy && onActivate(),
      });
      x += textWidth(text) + 1;
    }

    function openUrlButton(idSuffix, label, url) {
      const text = `[${label}]`;
      const mainW = textWidth(text);
      const showExt = hasCustomWebLinkOpener();
      const extText = '[↗]';
      const extW = showExt ? textWidth(extText) : 0;
      if (x && x + mainW + extW > w) {
        x = 0;
        y++;
      }
      body.push({
        id: `sn-act-${idSuffix}`,
        type: 'button',
        text,
        x,
        y,
        onActivate: () => !busy && openWebLink(url),
      });
      x += mainW;
      if (showExt) {
        body.push({
          id: `sn-act-${idSuffix}-ext`,
          type: 'button',
          text: extText,
          x,
          y,
          label: 'открыть в системном браузере',
          onActivate: () => !busy && openWebLinkExternal(url),
        });
        x += extW;
      }
      x += 1;
    }

    if (busy && !itemsList.length) line('загрузка…', PALETTE.amber);
    if (error) line(error, PALETTE.negative);

    if (owner === getOwner()) {
      if (!itemsList.length && !busy) {
        line('снапшотов пока нет.');
        line('открой любой диалог · настройки диалога · публичная ссылка, чтобы создать снапшот.');
      }
      const sessions = typeof getSessions === 'function' ? getSessions() : [];
      const sessionKeys = new Set(sessions.map((s) => s.key));
      for (const snap of itemsList) {
        const dateStr = formatSnapshotTime(snap.createdAt);
        const meta = [dateStr, `сообщений: ${snap.messageCount || 0}`, `/snapshots/${snap.id}`]
          .filter(Boolean)
          .join(' · ');
        line(snap.title || 'диалог', PALETTE.foreground);
        line(meta, PALETTE.dim);

        if (confirmId === snap.id) {
          line('отозвать снапшот? публичная ссылка сразу перестанет работать.', PALETTE.amber);
          button(`ok-${snap.id}`, 'подтвердить', () => revoke(snap));
          button(`no-${snap.id}`, 'отмена', () => {
            confirmId = '';
            draw();
          });
        } else {
          openUrlButton(`open-${snap.id}`, 'открыть', snap.url);
          button(`copy-${snap.id}`, 'копировать', async () => {
            showNotice((await copyTextToClipboard(snap.url)) ? 'ссылка скопирована' : 'не удалось скопировать');
          });
          button(`upd-${snap.id}`, updatingId === snap.id ? 'обновление…' : 'обновить', () => update(snap));
          if (snap.sessionKey && sessionKeys.has(snap.sessionKey) && selectSession) {
            button(`chat-${snap.id}`, 'к чату', () => selectSession(snap.sessionKey));
          }
          button(`rev-${snap.id}`, 'отозвать', () => {
            confirmId = snap.id;
            draw();
          });
        }
        y += 2;
        x = 0;
      }
    }

    const h = Math.max(1, (sheet?.dividerY ?? height - 1) - 3);
    const titleX = 2 + inset;
    const headerEnd = Math.max(titleX + 4, width - 2 - reserve);
    const refBtn = actionButton('refresh', {
      id: 'sn-refresh',
      x: 0,
      y: 1,
      room: Math.max(3, headerEnd - titleX - Math.max(10, textWidth('снапшоты') + 2)),
      onActivate: () => refresh(),
    });
    refBtn.x = Math.max(titleX + 2, headerEnd - textWidth(refBtn.text));
    refBtn.buttonSurface = 'header';
    const titleWidth = Math.max(1, refBtn.x - titleX - 1);

    return [
      {
        id: 'sn-box',
        type: 'box',
        x: 0,
        y: 0,
        width,
        height,
        color: PALETTE.line,
        dividers: sheet ? [2, sheet.dividerY] : [2],
      },
      {
        id: 'sn-title',
        type: 'text',
        x: titleX,
        y: 1,
        width: titleWidth,
        text: fitText('снапшоты', titleWidth, true),
        color: PALETTE.foreground,
      },
      refBtn,
      {
        id: 'sn-list',
        type: 'scroll',
        x: 2,
        y: 3,
        width: w + 2,
        height: h,
        contentRows: Math.max(h, y + 1),
        items: body,
        label: 'снапшоты',
      },
      ...(sheet?.items || []),
    ];
  }

  return { build, refresh };
}

export function buildChatSnapshotsModalOverlay(ctx) {
  const {
    state,
    draw,
    showNotice,
    copyTextToClipboard,
    createChatSnapshot,
    updateChatSnapshot,
    revokeChatSnapshot,
    openSnapshotsView,
  } = ctx;
  const m = state.modal;
  if (!m || m.kind !== 'chat-snapshots') return null;

  const w = Math.max(36, Math.min(state.cols - 4, 72));
  const h = Math.max(14, Math.min(state.rows - 4, 28));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.floor((state.rows - h) / 2);
  const innerW = Math.max(16, w - 6);

  const createTxt = m.creating ? '[создание…]' : '[создать снапшот]';
  const allTxt = '[все снапшоты]';
  const createW = textWidth(createTxt);
  const allW = textWidth(allTxt);

  const scrollItems = [];
  let sy = 0;
  let sx = 0;
  function sLine(value, color = PALETTE.muted) {
    if (sx) {
      sy++;
      sx = 0;
    }
    for (const line of wrapWords(value, innerW)) {
      scrollItems.push({ id: `csm-l-${sy}`, type: 'text', x: 1, y: sy++, width: innerW, text: line, color });
    }
  }
  function sBtn(idSuffix, label, onActivate, intent) {
    const text = `[${label}]`;
    if (sx && sx + textWidth(text) > innerW) {
      sx = 0;
      sy++;
    }
    scrollItems.push({
      id: `csm-b-${idSuffix}`,
      type: 'button',
      x: 1 + sx,
      y: sy,
      text,
      ...(intent ? { intent } : {}),
      onActivate: () => !m.busy && onActivate(),
    });
    sx += textWidth(text) + 1;
  }

  if (m.loading) {
    sLine('загрузка снапшотов…', PALETTE.amber);
  } else if (m.error) {
    sLine(m.error, PALETTE.negative);
  } else if (!Array.isArray(m.items) || !m.items.length) {
    sLine('у этого диалога пока нет снапшотов.');
    sLine('снапшот фиксирует текущие сообщения и доступен по публичной ссылке.', PALETTE.dim);
  } else {
    for (const snap of m.items) {
      const dateStr = formatSnapshotTime(snap.createdAt);
      const header = [dateStr, `сообщений: ${snap.messageCount || 0}`].filter(Boolean).join(' · ');
      sLine(header, PALETTE.foreground);
      sLine(snap.url || `/snapshots/${snap.id}`, PALETTE.dim);
      if (m.confirmId === snap.id) {
        sLine('отозвать снапшот? ссылка перестанет работать.', PALETTE.amber);
        sBtn(`ok-${snap.id}`, 'подтвердить', () => revokeChatSnapshot(snap.id, m.sessionKey));
        sBtn(`no-${snap.id}`, 'отмена', () => {
          m.confirmId = '';
          draw();
        });
      } else {
        const openTxt = '[открыть]';
        const openW = textWidth(openTxt);
        const showExt = hasCustomWebLinkOpener();
        const extTxt = '[↗]';
        const extW = showExt ? textWidth(extTxt) : 0;
        if (sx && sx + openW + extW > innerW) {
          sx = 0;
          sy++;
        }
        scrollItems.push({
          id: `csm-b-open-${snap.id}`,
          type: 'button',
          x: 1 + sx,
          y: sy,
          text: openTxt,
          onActivate: () => !m.busy && openWebLink(snap.url),
        });
        sx += openW;
        if (showExt) {
          scrollItems.push({
            id: `csm-b-open-${snap.id}-ext`,
            type: 'button',
            x: 1 + sx,
            y: sy,
            text: extTxt,
            label: 'открыть в системном браузере',
            onActivate: () => !m.busy && openWebLinkExternal(snap.url),
          });
          sx += extW;
        }
        sx += 1;
        sBtn(`copy-${snap.id}`, 'копировать', async () => {
          showNotice((await copyTextToClipboard(snap.url)) ? 'ссылка скопирована' : 'не удалось скопировать');
        });
        sBtn(`upd-${snap.id}`, m.updatingId === snap.id ? 'обновление…' : 'обновить', () =>
          updateChatSnapshot?.(snap.id, m.sessionKey)
        );
        sBtn(`rev-${snap.id}`, 'отозвать', () => {
          m.confirmId = snap.id;
          draw();
        });
      }
      sy += 2;
      sx = 0;
    }
  }

  const scrollH = Math.max(4, h - 7);
  const titleText = fitText(`снапшоты · ${m.title || 'диалог'}`, Math.max(10, w - 10), true);

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: 'снапшоты диалога',
    onDismiss: () => {
      state.modal = null;
      draw();
    },
    items: [
      {
        id: 'csm-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: titleText,
        color: PALETTE.muted,
        dividers: [4],
      },
      {
        id: 'csm-close',
        type: 'button',
        x: w - 5,
        y: 0,
        text: '[×]',
        bg: PALETTE.background,
        label: 'закрыть окно',
        onActivate: () => {
          state.modal = null;
          draw();
        },
      },
      {
        id: 'csm-create',
        type: 'button',
        x: 3,
        y: 2,
        text: createTxt,
        intent: 'success',
        disabled: Boolean(m.busy || m.creating),
        onActivate: () => createChatSnapshot(m.sessionKey),
      },
      ...(3 + createW + 2 + allW <= w - 3
        ? [
            {
              id: 'csm-all',
              type: 'button',
              x: w - 3 - allW,
              y: 2,
              text: allTxt,
              onActivate: () => {
                state.modal = null;
                openSnapshotsView();
              },
            },
          ]
        : []),
      {
        id: 'csm-scroll',
        type: 'scroll',
        x: 2,
        y: 5,
        width: w - 3,
        height: scrollH,
        contentRows: Math.max(scrollH, sy + 1),
        items: scrollItems,
        label: 'список снапшотов',
      },
    ],
  };
}
