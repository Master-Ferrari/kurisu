const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

export const LIMIT_HISTORY_BUCKET_MS = 30 * MIN_MS;
export const LIMIT_HISTORY_RETENTION_MS = 180 * DAY_MS;

const WEEKLY_MIN_DURATION_MS = 6 * DAY_MS;
const TRACKED_ENGINES = ["codex", "agy"];

function clampPct(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function parseDurationMs(text) {
  const s = String(text || "").trim().toLowerCase();
  if (!s) return 0;
  const m = s.match(
    /(?:^|[^a-zа-яё0-9])(\d+)\s*[- ]?\s*(недел[а-яё]*|weeks?|w(?=$|[^a-zа-яё0-9])|сут[а-яё]*|дн[а-яё]*|день|days?|д(?=$|[^a-zа-яё0-9])|d(?=$|[^a-zа-яё0-9])|час[а-яё]*|hours?|hrs?|ч(?=$|[^a-zа-яё0-9])|h(?=$|[^a-zа-яё0-9])|мин[а-яё]*|mins?|minutes?|м(?=$|[^a-zа-яё0-9])|m(?=$|[^a-zа-яё0-9]))/
  );
  if (m) {
    const n = Number(m[1]);
    const u = m[2];
    if (n > 0) {
      if (/^(недел|week|w)/.test(u)) return n * 7 * DAY_MS;
      if (/^(сут|дн|день|day|д|d)/.test(u)) return n * DAY_MS;
      if (/^(час|hour|hr|ч|h)/.test(u)) return n * HOUR_MS;
      if (/^(мин|min|м|m)/.test(u)) return n * MIN_MS;
    }
  }
  if (/\b(?:one|1)\s*[- ]?\s*week\b|\bweekly\b|\bweek\b|недел/.test(s)) return 7 * DAY_MS;
  if (/\b(?:one|1)\s*[- ]?\s*day\b|\bdaily\b|сутк|день/.test(s)) return DAY_MS;
  if (/\bhourly\b|\bhour\b|час/.test(s)) return HOUR_MS;
  return 0;
}

function isWeeklyWindow(entry, now) {
  const dur = parseDurationMs(entry?.label);
  if (dur >= WEEKLY_MIN_DURATION_MS) return true;
  if (dur > 0 && dur < WEEKLY_MIN_DURATION_MS) return false;
  const resetAt = Number(entry?.resetAt || 0);
  return Number.isFinite(resetAt) && resetAt - now > 24 * HOUR_MS;
}

export function extractWeeklyRemaining(engine, payload, now = Date.now()) {
  if (!payload || payload.ok !== true) return null;
  if (engine === "codex") {
    const windows = Array.isArray(payload.providers?.[0]?.windows) ? payload.providers[0].windows : [];
    if (!windows.length) return null;
    const weekly =
      windows.find((w) => isWeeklyWindow(w, now)) ||
      (windows.length >= 2 ? windows[1] : windows[0]);
    const remainingPercent = clampPct(weekly?.remainingPercent);
    if (remainingPercent === null) return null;
    return {
      remainingPercent,
      resetAt: Math.max(0, Math.round(Number(weekly?.resetAt || 0) || 0)),
    };
  }
  if (engine === "agy") {
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (!items.length) return null;
    const valid = items.filter((it) => clampPct(it?.remainingPercent) !== null);
    if (!valid.length) return null;
    const weeklyItems = valid.filter((it) => isWeeklyWindow(it, now));
    const pool = weeklyItems.length ? weeklyItems : valid;
    let best = null;
    for (const item of pool) {
      const pct = clampPct(item.remainingPercent);
      if (pct === null) continue;
      if (!best || pct < best.remainingPercent) {
        best = {
          remainingPercent: pct,
          resetAt: Math.max(0, Math.round(Number(item.resetAt || 0) || 0)),
        };
      }
    }
    return best;
  }
  return null;
}

export function createNodeLimitHistory({
  db,
  nodes = null,
  clock = () => Date.now(),
  bucketMs = LIMIT_HISTORY_BUCKET_MS,
  retentionMs = LIMIT_HISTORY_RETENTION_MS,
}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS node_limit_history (
      node_id TEXT NOT NULL,
      engine TEXT NOT NULL CHECK (engine IN ('codex', 'agy')),
      bucket_ts INTEGER NOT NULL,
      remaining_percent REAL NOT NULL,
      reset_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (node_id, engine, bucket_ts)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_node_limit_history_node_ts
      ON node_limit_history (node_id, bucket_ts);
  `);

  const upsertStmt = db.prepare(`
    INSERT INTO node_limit_history (node_id, engine, bucket_ts, remaining_percent, reset_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (node_id, engine, bucket_ts) DO UPDATE SET
      remaining_percent = excluded.remaining_percent,
      reset_at = excluded.reset_at
  `);
  const listStmt = db.prepare(`
    SELECT engine, bucket_ts, remaining_percent, reset_at
    FROM node_limit_history
    WHERE node_id = ? AND bucket_ts >= ? AND bucket_ts <= ?
    ORDER BY bucket_ts ASC
  `);
  const latestNodeStmt = db.prepare(`
    SELECT MAX(bucket_ts) AS ts
    FROM node_limit_history
    WHERE node_id = ?
  `);
  const latestEngineStmt = db.prepare(`
    SELECT MAX(bucket_ts) AS ts
    FROM node_limit_history
    WHERE node_id = ? AND engine = ?
  `);
  const pruneStmt = db.prepare(`
    DELETE FROM node_limit_history
    WHERE bucket_ts < ?
  `);
  const forgetStmt = db.prepare(`
    DELETE FROM node_limit_history
    WHERE node_id = ?
  `);

  let lastPruneAt = 0;
  const inFlightNodes = new Map();
  let initialTimer = null;
  let intervalTimer = null;

  function maybePrune(now) {
    if (now - lastPruneAt < 6 * HOUR_MS) return;
    lastPruneAt = now;
    try {
      pruneStmt.run(now - retentionMs);
    } catch {}
  }

  function recordSample(nodeId, engine, remainingPercent, { resetAt = 0, ts = clock() } = {}) {
    const id = String(nodeId || "").trim();
    if (!id || !TRACKED_ENGINES.includes(engine)) return null;
    const pct = clampPct(remainingPercent);
    if (pct === null) return null;
    const now = Number(ts) || clock();
    const bucketTs = Math.floor(now / bucketMs) * bucketMs;
    const reset = Math.max(0, Math.round(Number(resetAt || 0) || 0));
    upsertStmt.run(id, engine, bucketTs, pct, reset);
    maybePrune(now);
    return { nodeId: id, engine, ts: bucketTs, pct, resetAt: reset };
  }

  function record(nodeId, engine, payload, now = clock()) {
    const extracted = extractWeeklyRemaining(engine, payload, now);
    if (!extracted) return null;
    return recordSample(nodeId, engine, extracted.remainingPercent, {
      resetAt: extracted.resetAt,
      ts: now,
    });
  }

  function latestTs(nodeId, engine = null) {
    const id = String(nodeId || "").trim();
    if (!id) return 0;
    const row = engine ? latestEngineStmt.get(id, engine) : latestNodeStmt.get(id);
    return Number(row?.ts || 0);
  }

  function getHistory(nodeId, { since = 0, until = clock() } = {}) {
    const id = String(nodeId || "").trim();
    const now = Number(until) || clock();
    const from = Math.max(0, Number(since) || 0);
    const rows = id ? listStmt.all(id, from, now + bucketMs) : [];
    const engines = { codex: [], agy: [] };
    let oldestTs = 0;
    for (const row of rows) {
      if (!engines[row.engine]) continue;
      const ts = Number(row.bucket_ts);
      if (!oldestTs || ts < oldestTs) oldestTs = ts;
      engines[row.engine].push({
        ts,
        pct: Number(row.remaining_percent),
        resetAt: Number(row.reset_at || 0),
      });
    }
    return {
      nodeId: id,
      bucketMs,
      now,
      oldestTs: oldestTs || now,
      engines,
    };
  }

  async function sampleNode(nodeId, { force = false } = {}) {
    const id = String(nodeId || "").trim();
    if (!id || typeof nodes?.engineForLimits !== "function") return [];
    if (inFlightNodes.has(id)) return inFlightNodes.get(id);
    const work = (async () => {
      const results = [];
      await Promise.all(
        TRACKED_ENGINES.map(async (engine) => {
          const eng = nodes.engineForLimits(id, engine);
          if (!eng || typeof eng.getRateLimits !== "function") return;
          try {
            const payload = await eng.getRateLimits({ force });
            const saved = record(id, engine, payload);
            if (saved) results.push(saved);
          } catch {}
        })
      );
      return results;
    })().finally(() => {
      inFlightNodes.delete(id);
    });
    inFlightNodes.set(id, work);
    return work;
  }

  async function sampleAllOnline({ force = false } = {}) {
    if (typeof nodes?.listOnlineRoutes !== "function") return [];
    const routes = nodes.listOnlineRoutes();
    const all = [];
    for (const r of routes) {
      const res = await sampleNode(r.id, { force });
      all.push(...res);
    }
    return all;
  }

  function startScheduler({ intervalMs = 15 * MIN_MS, initialDelayMs = 15_000 } = {}) {
    stopScheduler();
    initialTimer = setTimeout(() => {
      initialTimer = null;
      sampleAllOnline({ force: false }).catch(() => {});
    }, initialDelayMs);
    initialTimer.unref?.();
    intervalTimer = setInterval(() => {
      sampleAllOnline({ force: false }).catch(() => {});
    }, intervalMs);
    intervalTimer.unref?.();
  }

  function stopScheduler() {
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  }

  function forgetNode(nodeId) {
    const id = String(nodeId || "").trim();
    if (id) forgetStmt.run(id);
  }

  return {
    record,
    recordSample,
    latestTs,
    getHistory,
    sampleNode,
    sampleAllOnline,
    startScheduler,
    stopScheduler,
    forgetNode,
  };
}
