export const QUEUE_STATUS_WAIT = 'отправится позже · агент занят';
export const QUEUE_STATUS_TOGETHER = 'отправится вместе';
export const QUEUE_STATUS_MORE_LATER = 'отправится ещё позже';

export const QUEUE_REASON_LABELS = Object.freeze({
  chat_busy: QUEUE_STATUS_WAIT,
  idle: 'ожидает отправки',
  compacting: 'отправится позже · сжатие контекста',
  concurrency_limit: 'отправится позже · лимит активных чатов',
  server_restarting: 'отправится позже · перезагрузка сервера',
  node_updating: 'отправится позже · обновление ноды',
  node_offline: 'отправится позже · нода недоступна',
  starting: 'запуск…',
  queued_behind: QUEUE_STATUS_MORE_LATER,
});

// Automatic compaction appends a system row after the assistant placeholder.
// Its completion alone says nothing about the outcome of the turn.
export function canResumeDeferredQueue(snapshot) {
  if (snapshot?.hasActiveRun !== false || snapshot.nodeUnavailable) return false;
  if (snapshot.queued?.some(item => !item.error)) return false;
  if (!Array.isArray(snapshot.messages)) return snapshot.lastTurnStatus === 'complete';
  const last = snapshot.messages.findLast(m => m.role === 'assistant' || m.role === 'user');
  return last?.role === 'assistant' && last.status === 'complete';
}

export function formatQueueStatus(reason) {
  return QUEUE_REASON_LABELS[String(reason || '')] || QUEUE_STATUS_WAIT;
}

/**
 * Annotates server-side queued turns with display statuses based on their wait reason.
 * Failed items keep their error string; live items show the active wait reason on the
 * first pending turn and wave-like ordering on subsequent turns in the same chat.
 */
export function describeServerQueue(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];

  const totalLive = list.filter((item) => !item?.error).length;
  let liveIdx = 0;

  return list.map((item, index) => {
    if (item?.error) {
      return {
        item,
        index,
        wave: 0,
        totalWaves: totalLive,
        isWaveStart: true,
        separate: false,
        canToggleSeparate: false,
        statusLabel: String(item.error),
      };
    }

    const wave = liveIdx + 1;
    let statusLabel;
    if (liveIdx === 0) {
      statusLabel = formatQueueStatus(item?.reason);
    } else if (item?.reason && item.reason !== 'queued_behind' && QUEUE_REASON_LABELS[item.reason]) {
      statusLabel = QUEUE_REASON_LABELS[item.reason];
    } else if (totalLive >= 3) {
      statusLabel = `${QUEUE_STATUS_MORE_LATER} · ${wave}`;
    } else {
      statusLabel = QUEUE_STATUS_MORE_LATER;
    }
    liveIdx += 1;

    return {
      item,
      index,
      wave,
      totalWaves: totalLive,
      isWaveStart: true,
      separate: false,
      canToggleSeparate: false,
      statusLabel,
    };
  });
}

/**
 * Annotates client-side deferred queue items with their wave number and display status.
 * Wave 1 always starts at index 0. Any subsequent item with `separate: true` begins a new wave;
 * items with `!separate` are merged into the preceding wave when flushed.
 */
export function describeDeferredQueue(items, opts = null) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];

  const firstStatus = opts?.reason ? formatQueueStatus(opts.reason) : QUEUE_STATUS_WAIT;
  let wave = 1;
  const meta = list.map((item, index) => {
    const isWaveStart = index === 0 || Boolean(item?.separate);
    if (index > 0 && isWaveStart) wave += 1;
    return {
      item,
      index,
      wave,
      isWaveStart,
      separate: index > 0 && Boolean(item?.separate),
      canToggleSeparate: index > 0,
    };
  });

  const totalWaves = wave;
  return meta.map((entry) => {
    let statusLabel;
    if (entry.index === 0) {
      statusLabel = firstStatus;
    } else if (!entry.isWaveStart) {
      statusLabel = QUEUE_STATUS_TOGETHER;
    } else if (totalWaves >= 3) {
      statusLabel = `${QUEUE_STATUS_MORE_LATER} · ${entry.wave}`;
    } else {
      statusLabel = QUEUE_STATUS_MORE_LATER;
    }
    return { ...entry, totalWaves, statusLabel };
  });
}

/**
 * Splits off the first wave (index 0 plus all consecutive merged items) from the deferred queue.
 * Remaining items keep their `separate` flags intact so restoring `batch` on send failure
 * preserves wave boundaries.
 */
export function takeNextDeferredWave(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { batch: [], rest: [] };
  let splitIdx = 1;
  while (splitIdx < list.length && !list[splitIdx]?.separate) {
    splitIdx += 1;
  }
  return {
    batch: list.slice(0, splitIdx),
    rest: list.slice(splitIdx),
  };
}

/**
 * Removes an item by id from a deferred queue array, returning the removed item and remaining array.
 * If a wave-starting item (index > 0 with `separate: true`) is removed and the immediately following
 * item was merged into that wave, the following item inherits `separate: true` so it stays in the
 * later wave instead of silently merging into the earlier wave.
 */
export function removeDeferredItem(items, id) {
  const list = Array.isArray(items) ? items : [];
  const idx = list.findIndex((x) => x && x.id === id);
  if (idx < 0) return { removed: null, rest: list.slice() };
  const removed = list[idx];
  const rest = [...list.slice(0, idx), ...list.slice(idx + 1)];
  if (idx > 0 && removed?.separate && rest[idx] && !rest[idx].separate) {
    rest[idx] = { ...rest[idx], separate: true };
  }
  return { removed, rest };
}

/**
 * Toggles an item's wave mode (`separate`) for any item after index 0.
 */
export function toggleDeferredItemMode(items, id) {
  const list = Array.isArray(items) ? items : [];
  const idx = list.findIndex((x) => x && x.id === id);
  if (idx <= 0) return { changed: false, items: list.slice(), separate: false };
  const nextSeparate = !list[idx]?.separate;
  const next = list.slice();
  next[idx] = { ...list[idx], separate: nextSeparate };
  return { changed: true, items: next, separate: nextSeparate };
}
