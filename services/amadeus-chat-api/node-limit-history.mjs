const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

export const LIMIT_HISTORY_BUCKET_MS = 30 * MIN_MS;
export const LIMIT_HISTORY_RETENTION_MS = 180 * DAY_MS;

const WEEKLY_MIN_DURATION_MS = 6 * DAY_MS;
const POLL_ENGINES = ["codex", "agy", "claude"];
export const TRACKED_POOLS = ["codex", "agy", "agy_claude", "claude"];
const MAX_PCT_PER_UNIT = Object.freeze({ codex: 0.25, agy: 0.6, agy_claude: 0.6, claude: 0.35 });
const POOL_LABELS = Object.freeze({ codex: "codex", agy: "gemini", agy_claude: "opus", claude: "claude" });

const CLAUDE_GROUP_RE = /(?:claude|opus|sonnet|haiku|gpt|openai)/i;

function clampPct(val) {
  if (val == null || val === "") return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

function round1(val) {
  return Math.round((Number(val) || 0) * 10) / 10;
}

function round2(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

export function classifyLedgerPool(engine, model = "") {
  if (engine === "claude") return "claude";
  if (engine !== "agy") return "codex";
  return CLAUDE_GROUP_RE.test(String(model || "")) ? "agy_claude" : "agy";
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

function pickLowestRemaining(items) {
  let best = null;
  for (const item of items) {
    const pct = clampPct(item?.remainingPercent);
    if (pct === null) continue;
    if (!best || pct < best.remainingPercent) {
      best = {
        remainingPercent: pct,
        resetAt: Math.max(0, Math.round(Number(item?.resetAt || 0) || 0)),
      };
    }
  }
  return best;
}

export function extractWeeklyRemaining(engine, payload, now = Date.now()) {
  if (!payload || payload.ok !== true) return null;
  if (engine === "codex" || engine === "claude") {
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
    return pickLowestRemaining(weeklyItems.length ? weeklyItems : valid);
  }
  return null;
}

/**
 * Extract all distinct weekly quota pools from an engine's rate-limit payload.
 * For AGY, separates Gemini Models (`agy`) and Claude/Opus/GPT models (`agy_claude`).
 */
export function extractWeeklyPools(engine, payload, now = Date.now()) {
  if (!payload || payload.ok !== true) return [];
  if (engine === "codex" || engine === "claude") {
    const res = extractWeeklyRemaining(engine, payload, now);
    return res ? [{ pool: engine, ...res }] : [];
  }
  if (engine === "agy") {
    const items = Array.isArray(payload.items) ? payload.items : [];
    if (!items.length) return [];
    const valid = items.filter((it) => clampPct(it?.remainingPercent) !== null);
    if (!valid.length) return [];
    const weeklyItems = valid.filter((it) => isWeeklyWindow(it, now));
    const poolItems = weeklyItems.length ? weeklyItems : valid;

    const claudeItems = poolItems.filter((it) => CLAUDE_GROUP_RE.test(String(it?.group || "")));
    const geminiItems = poolItems.filter((it) => !CLAUDE_GROUP_RE.test(String(it?.group || "")));

    const out = [];
    const gemBest = pickLowestRemaining(geminiItems);
    if (gemBest) out.push({ pool: "agy", ...gemBest });
    const claudeBest = pickLowestRemaining(claudeItems);
    if (claudeBest) out.push({ pool: "agy_claude", ...claudeBest });
    if (!out.length) {
      const anyBest = pickLowestRemaining(poolItems);
      if (anyBest) out.push({ pool: "agy", ...anyBest });
    }
    return out;
  }
  return [];
}

function splitEngineCycles(points, now) {
  if (!Array.isArray(points) || !points.length) return [];
  const sorted = [...points].sort((a, b) => a.ts - b.ts);
  const rawCycles = [];
  let cur = null;
  for (const pt of sorted) {
    const prev = cur ? cur.points[cur.points.length - 1] : null;
    const resetChanged =
      cur &&
      pt.resetAt > 0 &&
      cur.resetAt > 0 &&
      Math.abs(pt.resetAt - cur.resetAt) > 6 * HOUR_MS;
    const jumpedUp = prev && pt.pct - prev.pct >= 20;
    if (!cur || resetChanged || jumpedUp) {
      cur = { points: [pt], resetAt: pt.resetAt > 0 ? pt.resetAt : 0 };
      rawCycles.push(cur);
    } else {
      cur.points.push(pt);
      if (pt.resetAt > 0) cur.resetAt = pt.resetAt;
    }
  }

  const cycles = [];
  for (let i = 0; i < rawCycles.length; i++) {
    const rc = rawCycles[i];
    const isLast = i === rawCycles.length - 1;
    const firstTs = rc.points[0].ts;
    const lastPt = rc.points[rc.points.length - 1];
    const prevCycle = cycles.length ? cycles[cycles.length - 1] : null;
    const nextFirstTs = !isLast ? rawCycles[i + 1].points[0].ts : 0;

    let start = rc.resetAt > 0 ? rc.resetAt - 7 * DAY_MS : firstTs;
    if (prevCycle && start < prevCycle.end) start = prevCycle.end;
    if (start > lastPt.ts) start = firstTs;

    const expired = rc.resetAt > 0 && now >= rc.resetAt;
    const isCurrent = isLast && !expired;
    let end = isCurrent
      ? Math.max(now, lastPt.ts)
      : rc.resetAt > 0 && (!nextFirstTs || rc.resetAt <= nextFirstTs)
        ? rc.resetAt
        : lastPt.ts;
    if (end < start) end = lastPt.ts;

    const minRem = isCurrent
      ? lastPt.pct
      : rc.points.reduce((m, p) => Math.min(m, p.pct), lastPt.pct);
    const usedPct = Math.max(0, Math.min(100, round1(100 - minRem)));
    cycles.push({
      points: rc.points,
      start,
      end,
      resetAt: rc.resetAt,
      usedPct,
      remainingPct: minRem,
      isCurrent,
    });
  }
  return cycles;
}

/**
 * Interval-based (drop-span) attribution of real weekly limit drops across users.
 * - Pre-observation prefix [cycle.start, firstPt.ts]: distributes (100 - firstPt.pct) proportionally to units.
 * - Observed history intervals: merges consecutive flat buckets into drop-spans until remaining_percent drops,
 *   then attributes each real drop strictly to users who actually ran turns during that span.
 * - Guards against external CLI usage via MAX_PCT_PER_UNIT cap and zero-attribution for empty spans.
 */
export function computeNodeUserWeeklyUsage({
  engines,
  ledgerRows = [],
  now = Date.now(),
  bucketMs = LIMIT_HISTORY_BUCKET_MS,
}) {
  const weeklyByUser = {};
  const currentCycleByPool = {};
  const ownerCycleStats = {}; // `${owner}:${pool}` -> { units, turnsCount }
  const seriesMap = new Map(); // `${owner}:${pool}` -> { owner, engine: pool, currentPct, maxPct, segments }
  const currentEngineActive = { codex: false, agy: false, agy_claude: false, claude: false };

  for (const pool of TRACKED_POOLS) {
    const pts = Array.isArray(engines?.[pool]) ? engines[pool] : [];
    const cycles = splitEngineCycles(pts, now);
    if (!cycles.length) continue;

    const poolRows = ledgerRows.filter(
      (r) => r && classifyLedgerPool(r.engine, r.model) === pool && Number(r.units) > 0 && r.owner
    );
    const maxRate = MAX_PCT_PER_UNIT[pool] ?? 0.25;

    for (const cycle of cycles) {
      if (cycle.isCurrent) {
        currentEngineActive[pool] = true;
        currentCycleByPool[pool] = {
          pool,
          label: POOL_LABELS[pool] || pool,
          cycleStart: cycle.start,
          resetAt: cycle.resetAt,
          nodeUsedPercent: cycle.usedPct,
          nodeRemainingPercent: cycle.remainingPct,
        };
      }
      const inCycle = poolRows.filter((r) => r.createdAt >= cycle.start && r.createdAt <= cycle.end);
      if (cycle.isCurrent) {
        for (const r of inCycle) {
          const statKey = `${r.owner}:${pool}`;
          if (!ownerCycleStats[statKey]) ownerCycleStats[statKey] = { units: 0, turnsCount: 0 };
          ownerCycleStats[statKey].units += Number(r.units || 0);
          ownerCycleStats[statKey].turnsCount += 1;
        }
      }
      if (!inCycle.length || cycle.usedPct <= 0) continue;

      // Build ordered drop-spans: prefix [cycle.start, firstPt.ts] + observed drop spans
      const spans = [];
      const firstPt = cycle.points[0];
      const prefixDrop = Math.max(0, round1(100 - firstPt.pct));
      if (prefixDrop > 0) {
        spans.push({ from: cycle.start, to: firstPt.ts, drop: prefixDrop, inclusiveStart: true });
      }
      let spanStartTs = firstPt.ts;
      let spanStartPct = firstPt.pct;
      for (let i = 1; i < cycle.points.length; i++) {
        const cur = cycle.points[i];
        const delta = round1(spanStartPct - cur.pct);
        if (delta > 0) {
          spans.push({ from: spanStartTs, to: cur.ts, drop: delta, inclusiveStart: false });
          spanStartTs = cur.ts;
          spanStartPct = cur.pct;
        } else if (cur.pct > spanStartPct) {
          spanStartPct = cur.pct;
        }
      }

      // Attribute each drop-span strictly to turns inside that span
      const ownerBucketDelta = new Map(); // owner -> Map<bucketTs, pctDelta>
      for (const span of spans) {
        const spanRows = inCycle.filter((r) =>
          span.inclusiveStart
            ? r.createdAt >= span.from && r.createdAt <= span.to
            : r.createdAt > span.from && r.createdAt <= span.to
        );
        if (!spanRows.length) continue;

        let spanUnits = 0;
        for (const r of spanRows) spanUnits += Number(r.units || 0);
        if (spanUnits <= 0) continue;

        const pctPerUnit = Math.min(span.drop / spanUnits, maxRate);
        for (const r of spanRows) {
          const owner = String(r.owner);
          const pctDelta = Number(r.units || 0) * pctPerUnit;
          if (pctDelta <= 0) continue;
          let bmap = ownerBucketDelta.get(owner);
          if (!bmap) {
            bmap = new Map();
            ownerBucketDelta.set(owner, bmap);
          }
          const bts = Math.max(cycle.start, Math.min(cycle.end, Math.floor(r.createdAt / bucketMs) * bucketMs));
          bmap.set(bts, (bmap.get(bts) || 0) + pctDelta);
        }
      }

      for (const [owner, bmap] of ownerBucketDelta.entries()) {
        const sortedBuckets = [...bmap.entries()].sort((a, b) => a[0] - b[0]);
        const seg = [{ ts: cycle.start, pct: 0 }];
        let cumPct = 0;
        let lastPct = 0;
        for (const [bts, deltaPct] of sortedBuckets) {
          cumPct += deltaPct;
          const pct = Math.min(100, round1(cumPct));
          const ptTs = Math.min(cycle.end, Math.max(cycle.start, bts + bucketMs));
          if (seg.length === 1 && bts > cycle.start) {
            seg.push({ ts: bts, pct: 0 });
          }
          if (seg[seg.length - 1].ts === ptTs) {
            seg[seg.length - 1].pct = pct;
          } else {
            seg.push({ ts: ptTs, pct });
          }
          lastPct = pct;
        }
        if (seg[seg.length - 1].ts < cycle.end) {
          seg.push({ ts: cycle.end, pct: lastPct });
        }

        if (cycle.isCurrent) {
          if (!weeklyByUser[owner]) weeklyByUser[owner] = {};
          weeklyByUser[owner][pool] = lastPct;
        }

        const key = `${owner}:${pool}`;
        let rec = seriesMap.get(key);
        if (!rec) {
          rec = { owner, engine: pool, currentPct: 0, maxPct: 0, segments: [] };
          seriesMap.set(key, rec);
        }
        if (cycle.isCurrent) rec.currentPct = lastPct;
        if (lastPct > rec.maxPct) rec.maxPct = lastPct;
        if (lastPct >= 0.2) rec.segments.push(seg);
      }
    }
  }

  const userSeries = [...seriesMap.values()]
    .filter((s) => s.segments.length > 0 && s.maxPct >= 0.2)
    .sort((a, b) => b.currentPct - a.currentPct || b.maxPct - a.maxPct);

  return { weeklyByUser, userSeries, currentEngineActive, currentCycleByPool, ownerCycleStats };
}

export function createNodeLimitHistory({
  db,
  nodes = null,
  listNodeUsageLedger = null,
  clock = () => Date.now(),
  bucketMs = LIMIT_HISTORY_BUCKET_MS,
  retentionMs = LIMIT_HISTORY_RETENTION_MS,
}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS node_limit_history (
      node_id TEXT NOT NULL,
      engine TEXT NOT NULL CHECK (engine IN ('codex', 'agy', 'agy_claude', 'claude')),
      bucket_ts INTEGER NOT NULL,
      remaining_percent REAL NOT NULL,
      reset_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (node_id, engine, bucket_ts)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_node_limit_history_node_ts
      ON node_limit_history (node_id, bucket_ts);
  `);

  // Migrate older CHECK(engine IN (...)) constraint to include 'agy_claude' and 'claude'
  const schemaRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'node_limit_history'")
    .get();
  if (schemaRow?.sql && (!schemaRow.sql.includes("agy_claude") || !schemaRow.sql.includes("'claude'"))) {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE node_limit_history_v2 (
        node_id TEXT NOT NULL,
        engine TEXT NOT NULL CHECK (engine IN ('codex', 'agy', 'agy_claude', 'claude')),
        bucket_ts INTEGER NOT NULL,
        remaining_percent REAL NOT NULL,
        reset_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, engine, bucket_ts)
      ) STRICT;
      INSERT INTO node_limit_history_v2 (node_id, engine, bucket_ts, remaining_percent, reset_at)
      SELECT node_id, engine, bucket_ts, remaining_percent, reset_at FROM node_limit_history;
      DROP TABLE node_limit_history;
      ALTER TABLE node_limit_history_v2 RENAME TO node_limit_history;
      CREATE INDEX IF NOT EXISTS idx_node_limit_history_node_ts
        ON node_limit_history (node_id, bucket_ts);
      COMMIT;
    `);
  }

  // Keep live windows separate from weekly accounting, including across Core restarts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS node_routing_limits (
      node_id TEXT NOT NULL,
      pool TEXT NOT NULL,
      window_hours INTEGER NOT NULL,
      sampled_at INTEGER NOT NULL,
      remaining_percent REAL NOT NULL,
      reset_at INTEGER NOT NULL,
      PRIMARY KEY (node_id, pool, window_hours)
    ) STRICT
  `);
  const saveWindow = db.prepare(`
    INSERT INTO node_routing_limits VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (node_id, pool, window_hours) DO UPDATE SET
      sampled_at = excluded.sampled_at,
      remaining_percent = excluded.remaining_percent,
      reset_at = excluded.reset_at
    WHERE excluded.sampled_at >= sampled_at
  `);
  const readWindows = db.prepare(`
    SELECT pool, MIN(remaining_percent) FILTER (
      WHERE sampled_at >= ? AND
        (CASE WHEN reset_at > 0 THEN reset_at ELSE sampled_at + window_hours * ? END) > ?
    ) AS pct FROM node_routing_limits WHERE node_id = ? GROUP BY pool
  `);
  const forgetWindows = db.prepare("DELETE FROM node_routing_limits WHERE node_id = ?");
  const pruneWindows = db.prepare("DELETE FROM node_routing_limits WHERE sampled_at < ?");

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
      pruneWindows.run(now - retentionMs);
    } catch {}
  }

  function recordSample(nodeId, engine, remainingPercent, { resetAt = 0, ts = clock() } = {}) {
    const id = String(nodeId || "").trim();
    if (!id || !TRACKED_POOLS.includes(engine)) return null;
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
    const id = String(nodeId || "").trim();
    if (!id || !POLL_ENGINES.includes(engine) || payload?.ok !== true) return null;
    const entries = engine === "agy" ? payload.items : payload.providers?.[0]?.windows;
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (entry?.remainingPercent == null) continue;
      const pct = clampPct(entry.remainingPercent);
      if (pct === null) continue;
      const label = String(entry.label || "").trim();
      const duration = parseDurationMs(label);
      const short = duration === 5 * HOUR_MS || /\bfive[ _-]hours?\b/i.test(label);
      if (!short && !isWeeklyWindow(entry, now)) continue;
      // Claude also reports separate model and OAuth quotas alongside the shared week.
      if (engine === "claude" && /\b(?:opus|sonnet|oauth)\b/i.test(label)) continue;
      const pool = classifyLedgerPool(engine, entry.group);
      saveWindow.run(id, pool, short ? 5 : 168, now, pct, Number(entry.resetAt) || 0);
    }
    const pools = extractWeeklyPools(engine, payload, now);
    if (!pools.length) return null;
    let primary = null;
    for (const p of pools) {
      const saved = recordSample(nodeId, p.pool, p.remainingPercent, {
        resetAt: p.resetAt,
        ts: now,
      });
      if (saved && (!primary || p.pool === engine)) primary = saved;
    }
    return primary;
  }

  function latestTs(nodeId, engine = null) {
    const id = String(nodeId || "").trim();
    if (!id) return 0;
    const row = engine ? latestEngineStmt.get(id, engine) : latestNodeStmt.get(id);
    return Number(row?.ts || 0);
  }

  const latestPoolStmt = db.prepare(`
    SELECT bucket_ts, remaining_percent, reset_at
    FROM node_limit_history
    WHERE node_id = ? AND engine = ?
    ORDER BY bucket_ts DESC
    LIMIT 1
  `);

  function getLatestRemaining(nodeId, now = clock()) {
    const id = String(nodeId || "").trim();
    const out = { codex: null, agy: null, agy_claude: null, claude: null };
    if (!id) return out;
    const nowMs = Number(now) || Date.now();
    const windows = readWindows.all(nowMs - 10 * DAY_MS, HOUR_MS, nowMs, id);
    for (const { pool, pct } of windows) out[pool] = pct;
    for (const pool of TRACKED_POOLS) {
      // Only fall back to history for legacy pools without a live snapshot.
      if (windows.some((w) => w.pool === pool)) continue;
      const row = latestPoolStmt.get(id, pool);
      if (!row) continue;
      const bucketTs = Number(row.bucket_ts || 0);
      const resetAt = Number(row.reset_at || 0);
      // Ignore very stale samples (> 10d) or samples whose quota window already reset.
      if (bucketTs > 0 && nowMs - bucketTs > 10 * DAY_MS) continue;
      if (resetAt > 0 && resetAt <= nowMs) continue;
      out[pool] = clampPct(row.remaining_percent);
    }
    return out;
  }

  function readLedgerRows(id, sinceMs, untilMs) {
    if (typeof listNodeUsageLedger === "function") {
      try {
        return listNodeUsageLedger(id, sinceMs, untilMs) || [];
      } catch {
        return [];
      }
    }
    try {
      const hasLedger = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'usage_ledger'")
        .get();
      if (!hasLedger) return [];
      const hasSessions = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'")
        .get();
      const cols = db.prepare("PRAGMA table_info(usage_ledger)").all();
      const hasNodeCol = cols.some((c) => c.name === "node_id");
      const hasModelCol = cols.some((c) => c.name === "model");
      const modelSel = hasModelCol ? "u.model" : "'' AS model";
      const modelSelPlain = hasModelCol ? "model" : "'' AS model";
      const sql = hasSessions && hasNodeCol
        ? `SELECT u.owner, u.engine, ${modelSel}, u.units, u.created_at
           FROM usage_ledger u
           LEFT JOIN sessions s ON s.session_key = u.session_key
           WHERE COALESCE(NULLIF(u.node_id, ''), NULLIF(s.node_id, ''), 'nd1') = ?
             AND u.created_at >= ? AND u.created_at <= ? AND u.units > 0
           ORDER BY u.created_at ASC`
        : hasNodeCol
          ? `SELECT owner, engine, ${modelSelPlain}, units, created_at
             FROM usage_ledger
             WHERE COALESCE(NULLIF(node_id, ''), 'nd1') = ?
               AND created_at >= ? AND created_at <= ? AND units > 0
             ORDER BY created_at ASC`
          : `SELECT owner, engine, ${modelSelPlain}, units, created_at
             FROM usage_ledger
             WHERE created_at >= ? AND created_at <= ? AND units > 0
             ORDER BY created_at ASC`;
      const rows = hasNodeCol
        ? db.prepare(sql).all(id, Math.floor(sinceMs), Math.floor(untilMs))
        : id === "nd1"
          ? db.prepare(sql).all(Math.floor(sinceMs), Math.floor(untilMs))
          : [];
      return rows.map((r) => ({
        owner: String(r.owner || ""),
        engine: r.engine === "agy" ? "agy" : r.engine === "claude" ? "claude" : "codex",
        model: String(r.model || ""),
        units: Number(r.units || 0),
        createdAt: Number(r.created_at || 0),
      }));
    } catch {
      return [];
    }
  }

  function buildHistoryRaw(nodeId, { since = 0, until = clock() } = {}) {
    const id = String(nodeId || "").trim();
    const now = Number(until) || clock();
    const from = Math.max(0, Number(since) || 0);
    const rows = id ? listStmt.all(id, from, now + bucketMs) : [];
    const engines = { codex: [], agy: [], agy_claude: [], claude: [] };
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
    const ledgerSince = Math.max(0, (oldestTs || now) - 8 * DAY_MS);
    const ledgerRows = id ? readLedgerRows(id, ledgerSince, now) : [];
    const computed = computeNodeUserWeeklyUsage({
      engines,
      ledgerRows,
      now,
      bucketMs,
    });
    return {
      nodeId: id,
      bucketMs,
      now,
      oldestTs: oldestTs || now,
      engines,
      ...computed,
    };
  }

  function getHistory(nodeId, opts = {}) {
    const full = buildHistoryRaw(nodeId, opts);
    return {
      nodeId: full.nodeId,
      bucketMs: full.bucketMs,
      now: full.now,
      oldestTs: full.oldestTs,
      engines: full.engines,
      weeklyByUser: full.weeklyByUser,
      userSeries: full.userSeries,
    };
  }

  /**
   * Anonymized client chart history for a node:
   * - Includes only main engine pools (`codex`, `agy`), omitting separate `agy_claude` (opus).
   * - Keeps rising curves for all active users, marking only `owner` as `self: true`
   *   and replacing all other owner IDs with opaque `u1`, `u2`, ... identifiers.
   */
  function getClientHistory(nodeId, owner, { allowedEngines = null, since = 0, until = clock() } = {}) {
    const id = String(nodeId || "").trim();
    const ownerStr = String(owner || "").trim();
    const full = buildHistoryRaw(id, { since, until });
    const allowSet = Array.isArray(allowedEngines) ? new Set(allowedEngines) : null;
    const chartEngines = POLL_ENGINES.filter((eng) => !allowSet || allowSet.has(eng));

    const engines = {};
    for (const eng of chartEngines) {
      engines[eng] = Array.isArray(full.engines?.[eng]) ? full.engines[eng] : [];
    }

    const rawSeries = (Array.isArray(full.userSeries) ? full.userSeries : []).filter(
      (s) => s && chartEngines.includes(s.engine) && Array.isArray(s.segments) && s.segments.length > 0
    );

    const ownerTotals = new Map();
    for (const s of rawSeries) {
      const o = String(s.owner || "");
      if (!o) continue;
      const rec = ownerTotals.get(o) || { owner: o, totalCurrent: 0, maxPct: 0 };
      rec.totalCurrent += Number(s.currentPct || 0);
      if (Number(s.maxPct || 0) > rec.maxPct) rec.maxPct = Number(s.maxPct || 0);
      ownerTotals.set(o, rec);
    }

    const rankedOthers = [...ownerTotals.values()]
      .filter((r) => r.owner !== ownerStr)
      .sort((a, b) => b.totalCurrent - a.totalCurrent || b.maxPct - a.maxPct);
    const prominentOthers = rankedOthers.filter((r) => r.maxPct >= 0.5).slice(0, 8);
    const keptOthers = prominentOthers.length ? prominentOthers : rankedOthers.slice(0, 6);

    const anonMap = new Map();
    keptOthers.forEach((r, idx) => {
      anonMap.set(r.owner, `u${idx + 1}`);
    });

    const userSeries = [];
    for (const s of rawSeries) {
      const o = String(s.owner || "");
      const isSelf = Boolean(ownerStr && o === ownerStr);
      if (!isSelf && !anonMap.has(o)) continue;
      userSeries.push({
        self: isSelf,
        seriesId: isSelf ? "self" : anonMap.get(o),
        engine: s.engine,
        currentPct: s.currentPct,
        maxPct: s.maxPct,
        segments: s.segments,
      });
    }

    return {
      nodeId: full.nodeId,
      bucketMs: full.bucketMs,
      now: full.now,
      oldestTs: full.oldestTs,
      engines,
      userSeries,
    };
  }

  /**
   * Owner-scoped personal share of current weekly node limits (returns ONLY this owner's stats).
   */
  function getOwnerWeeklyShare(nodeId, owner, { allowedEngines = null, until = clock() } = {}) {
    const id = String(nodeId || "").trim();
    const ownerStr = String(owner || "").trim();
    const now = Number(until) || clock();
    if (!id || !ownerStr) return { nodeId: id, updatedAt: now, pools: {} };
    const full = buildHistoryRaw(id, { since: now - 16 * DAY_MS, until: now });
    const allowSet = Array.isArray(allowedEngines) ? new Set(allowedEngines) : null;
    const pools = {};
    for (const pool of TRACKED_POOLS) {
      const parentEngine = pool === "codex" ? "codex" : pool === "claude" ? "claude" : "agy";
      if (allowSet && !allowSet.has(parentEngine)) continue;
      const cycle = full.currentCycleByPool[pool];
      if (!cycle) continue;
      const userUsedPercent = Number(full.weeklyByUser?.[ownerStr]?.[pool] || 0);
      const nodeUsedPercent = Number(cycle.nodeUsedPercent || 0);
      const shareOfUsedPercent =
        nodeUsedPercent > 0 ? Math.min(100, round1((userUsedPercent / nodeUsedPercent) * 100)) : 0;
      const st = full.ownerCycleStats[`${ownerStr}:${pool}`] || { units: 0, turnsCount: 0 };
      pools[pool] = {
        label: cycle.label,
        userUsedPercent,
        shareOfUsedPercent,
        nodeUsedPercent,
        nodeRemainingPercent: cycle.nodeRemainingPercent,
        cycleStart: cycle.cycleStart,
        resetAt: cycle.resetAt,
        units: round2(st.units),
        turnsCount: st.turnsCount,
      };
    }
    return {
      nodeId: id,
      updatedAt: now,
      pools,
    };
  }

  async function sampleNode(nodeId, { force = false } = {}) {
    const id = String(nodeId || "").trim();
    if (!id || typeof nodes?.engineForLimits !== "function") return [];
    if (inFlightNodes.has(id)) return inFlightNodes.get(id);
    const work = (async () => {
      const results = [];
      await Promise.all(
        POLL_ENGINES.map(async (engine) => {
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
    if (id) {
      forgetWindows.run(id);
      forgetStmt.run(id);
    }
  }

  return {
    record,
    recordSample,
    latestTs,
    getLatestRemaining,
    getHistory,
    getClientHistory,
    getOwnerWeeklyShare,
    sampleNode,
    sampleAllOnline,
    startScheduler,
    stopScheduler,
    forgetNode,
  };
}
