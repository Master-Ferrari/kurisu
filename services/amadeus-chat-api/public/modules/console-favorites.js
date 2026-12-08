const MAX_CONSOLE_FAVORITES = 200;

export function normalizeConsoleFavorites(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cmd = item.trim();
    if (!cmd || seen.has(cmd)) continue;
    seen.add(cmd);
    out.push(cmd);
    if (out.length >= MAX_CONSOLE_FAVORITES) break;
  }
  return out;
}

export function addConsoleFavorite(list, rawCommand) {
  const cur = normalizeConsoleFavorites(list);
  const command = String(rawCommand || '').trim();
  if (!command) return { list: cur, added: false, reason: 'empty' };
  if (cur.includes(command)) return { list: cur, added: false, reason: 'duplicate', command };
  if (cur.length >= MAX_CONSOLE_FAVORITES) return { list: cur, added: false, reason: 'limit', command };
  return { list: [...cur, command], added: true, command };
}

export function moveConsoleFavorite(list, index, step) {
  const cur = Array.isArray(list) ? [...list] : [];
  const next = index + step;
  if (index < 0 || index >= cur.length || next < 0 || next >= cur.length || step === 0) {
    return { list: cur, moved: false };
  }
  const [item] = cur.splice(index, 1);
  cur.splice(next, 0, item);
  return { list: cur, moved: true };
}

export function removeConsoleFavorite(list, index) {
  const cur = Array.isArray(list) ? [...list] : [];
  if (index < 0 || index >= cur.length) return { list: cur, removed: false };
  const [command] = cur.splice(index, 1);
  return { list: cur, removed: true, command };
}

export function formatConsoleFavoritePreview(command) {
  return String(command || '').replace(/\r?\n/g, ' ↵ ');
}

export function buildConsoleFavoritesItems({
  favorites = [],
  width = 20,
  activeCommand = '',
  hoverOnly = true,
  PALETTE,
  onSelect,
  onMove,
  onRemove,
}) {
  const items = [];
  const innerW = Math.max(8, Number(width || 0));
  if (!favorites.length) {
    items.push({
      id: 'cfav-empty',
      type: 'text',
      x: 0,
      y: 0,
      width: innerW,
      text: 'нет сохранённых команд',
      color: PALETTE.dim,
    });
    return { items, contentRows: 1 };
  }

  const activeTrimmed = String(activeCommand || '').trim();
  favorites.forEach((cmd, index) => {
    const hoverGroup = `cfav-${index}`;
    const moves = [-1, 1].filter((step) => favorites[index + step] !== undefined);
    const delX = Math.max(1, innerW - 3);
    const arrowsW = moves.length * 3;
    const arrowsX = Math.max(1, delX - arrowsW);
    const cmdW = hoverOnly ? Math.max(4, innerW) : Math.max(4, arrowsX - 1);
    const isCurrent = Boolean(activeTrimmed) && activeTrimmed === cmd;
    const rowBg = isCurrent ? PALETTE.activeBg : PALETTE.background;

    items.push({
      id: `cfav-${index}`,
      type: 'button',
      x: 0,
      y: index,
      width: cmdW,
      fullHitWidth: true,
      marquee: true,
      marqueeWidth: cmdW,
      hoverGroup,
      text: `› ${formatConsoleFavoritePreview(cmd)}`,
      label: `вставить команду ${cmd}`,
      color: isCurrent ? PALETTE.positive : PALETTE.muted,
      bg: isCurrent ? PALETTE.activeBg : undefined,
      onActivate: () => onSelect?.(cmd),
    });

    for (const [slot, step] of moves.entries()) {
      const up = step < 0;
      items.push({
        id: `cfav-move-${index}-${up ? 'up' : 'down'}`,
        type: 'button',
        x: arrowsX + slot * 3,
        y: index,
        text: up ? '[↑]' : '[↓]',
        color: PALETTE.muted,
        bg: rowBg,
        hoverGroup,
        hoverOnly,
        label: `переместить команду ${up ? 'вверх' : 'вниз'}`,
        onActivate: () => onMove?.(index, step),
      });
    }

    items.push({
      id: `cfav-del-${index}`,
      type: 'button',
      x: delX,
      y: index,
      text: '[×]',
      color: PALETTE.dim,
      bg: rowBg,
      hoverGroup,
      hoverOnly,
      intent: 'danger',
      label: 'удалить команду из избранного',
      onActivate: () => onRemove?.(index),
    });
  });

  return { items, contentRows: Math.max(1, favorites.length) };
}
