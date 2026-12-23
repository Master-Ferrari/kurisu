import { textWidth } from '../framemono/grid.js';
import { PALETTE as DEFAULT_PALETTE } from './constants.js';

export const CHART_ENGINES = Object.freeze(['codex', 'agy', 'claude']);

export const NODE_STATS_USER_COLORS = Object.freeze([
  '#7dd3fc',
  '#f472b6',
  '#c084fc',
  '#fb923c',
  '#2dd4bf',
  '#facc15',
  '#a5b4fc',
  '#fb7185',
]);

export function poolDisplayLabel(pool, short = false) {
  if (pool === 'agy_claude') return 'opus';
  if (pool === 'codex') return short ? 'cdx' : 'codex';
  if (pool === 'claude') return short ? 'cld' : 'claude';
  return 'agy';
}

export function nodeChartEngines(node) {
  const base = node?.engines?.length ? node.engines : CHART_ENGINES;
  return base.filter((e) => e === 'codex' || e === 'agy' || e === 'claude');
}

export function formatShortDate(ts) {
  const d = new Date(Number(ts || 0));
  if (Number.isNaN(d.getTime())) return '';
  return (
    String(d.getDate()).padStart(2, '0') +
    '.' +
    String(d.getMonth() + 1).padStart(2, '0')
  );
}

function escSvg(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildLimitChartPlot(
  items,
  {
    prefix = 'cfg',
    scrollId = 'scroll-node-chart',
    x = 0,
    y = 0,
    w,
    plotRows,
    engines,
    allEngines = engines,
    history,
    legendRight,
    legendMinX = x + 20,
    showLegend = true,
    showRemaining = true,
    labelRemaining = false,
    remainingLabelPrefix = 'лимит',
    remainingColor = null,
    selfColor = null,
    otherColors = null,
    showResetLabels = false,
    resetAtFallback = null,
    userSeries = [],
    ownerColors = null,
    userLabelFor = null,
    palette = DEFAULT_PALETTE,
    cellMetrics = { cellWidth: 10, cellHeight: 15, fontSize: 14 },
    emptyMessage = null,
    scrollKeyPrefix = '',
    onScrollKey = null,
  }
) {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const WINDOW_MS = 14 * DAY_MS;
  const divRel = plotRows + 2;
  const divY = y + divRel;

  const activeEngines = (Array.isArray(engines) ? engines : []).filter(
    (e) => e === 'codex' || e === 'agy' || e === 'claude'
  );
  const trackedEngines = (Array.isArray(allEngines) ? allEngines : activeEngines).filter(
    (e) => e === 'codex' || e === 'agy' || e === 'claude'
  );

  const engineColors = {
    codex: remainingColor || palette.green,
    agy: remainingColor || palette.light || palette.amber,
    claude: remainingColor || '#fb923c',
  };
  const legendEngines = showLegend && showRemaining ? activeEngines : [];

  // Colored legend in top border / divider
  const legendRuns = [];
  const compactLegend = w < 62 || legendEngines.length > 2;
  legendEngines.forEach((eng, idx) => {
    const pts = history?.engines?.[eng] || [];
    const last = pts.length ? pts[pts.length - 1] : null;
    const pctText = last ? `${Math.round(last.pct)}%` : '—';
    const nameText = poolDisplayLabel(eng, compactLegend);
    if (idx > 0) legendRuns.push({ text: '  ', color: palette.muted });
    legendRuns.push(
      { text: '● ' + nameText + ' ', color: engineColors[eng] || palette.foreground },
      { text: pctText, color: last ? palette.foreground : palette.dim }
    );
  });
  const legendWidth = legendRuns.reduce((sum, r) => sum + textWidth(r.text), 0);
  if (legendWidth > 0 && legendRight - legendWidth >= legendMinX) {
    items.push({
      id: prefix + '-chart-legend',
      type: 'rich',
      x: legendRight - legendWidth,
      y,
      width: legendWidth,
      bg: palette.background,
      runs: legendRuns,
    });
  }

  // Fixed Y-axis (100%..0%) + vertical rule + junction on divider
  const yLabels =
    plotRows === 5
      ? ['100%', ' 75%', ' 50%', ' 25%', '  0%']
      : plotRows === 3
        ? ['100%', ' 50%', '  0%']
        : Array.from({ length: plotRows }, (_, r) => {
            if (r === 0) return '100%';
            if (r === plotRows - 1) return '  0%';
            const pct = Math.round(100 * (1 - r / (plotRows - 1)));
            return String(pct).padStart(3, ' ') + '%';
          });
  for (let r = 0; r < plotRows; r++) {
    items.push({
      id: prefix + '-y-' + r,
      type: 'text',
      x: x + 2,
      y: y + 1 + r,
      width: 4,
      text: yLabels[r],
      color: palette.muted,
    });
    items.push({
      id: prefix + '-ya-' + r,
      type: 'text',
      x: x + 6,
      y: y + 1 + r,
      width: 1,
      text: '│',
      color: palette.muted,
    });
  }
  items.push(
    { id: prefix + '-ya-date', type: 'text', x: x + 6, y: y + 1 + plotRows, width: 1, text: '│', color: palette.muted },
    { id: prefix + '-ya-join', type: 'text', x: x + 6, y: divY, width: 1, text: '┴', color: palette.muted }
  );

  // Scrollable 2-week high-precision SVG plot (30-min buckets, 0%..100%, scrollbar directly on divY)
  const plotX = x + 7;
  const plotW = Math.max(8, w - 8);
  const colMs = WINDOW_MS / plotW;
  const now = Number(history?.now || Date.now());
  const oldestTs = Number(history?.oldestTs || now);

  // Extract each engine's latest expected reset timestamp in the upcoming window
  const MAX_FUTURE_RESET_MS = 10 * DAY_MS;
  const resetAtByEng = {};
  let maxResetAt = 0;
  for (const eng of trackedEngines) {
    const rawPts = Array.isArray(history?.engines?.[eng]) ? history.engines[eng] : [];
    let latestTsForReset = -Infinity;
    let latestReset = 0;
    for (const pt of rawPts) {
      const ts = Number(pt?.ts || 0);
      const resetAt = Number(pt?.resetAt || 0);
      if (!Number.isFinite(ts) || !Number.isFinite(resetAt) || resetAt <= 0) continue;
      if (ts >= latestTsForReset) {
        latestTsForReset = ts;
        latestReset = resetAt;
      }
    }
    if (!(latestReset > now && latestReset <= now + MAX_FUTURE_RESET_MS)) {
      const fb = Number(resetAtFallback?.[eng] || 0);
      if (Number.isFinite(fb) && fb > now && fb <= now + MAX_FUTURE_RESET_MS) {
        latestReset = fb;
      }
    }
    if (latestReset > now && latestReset <= now + MAX_FUTURE_RESET_MS) {
      resetAtByEng[eng] = latestReset;
      if (latestReset > maxResetAt) maxResetAt = latestReset;
    }
  }

  const endTs = maxResetAt > now ? maxResetAt + DAY_MS : now;
  const pastSpanMs = Math.max(28 * DAY_MS, now - oldestTs + 2 * DAY_MS);
  const futureSpanMs = Math.max(0, endTs - now);
  const spanMs = pastSpanMs + futureSpanMs;
  const contentCols = Math.max(plotW + 1, Math.min(2000, Math.ceil(spanMs / colMs)));
  const totalSpanMs = contentCols * colMs;
  const startTs = endTs - totalSpanMs;

  if (typeof onScrollKey === 'function') {
    onScrollKey(`${history?.nodeId || scrollKeyPrefix || ''}:${plotW}:${contentCols}`);
  }

  const cw = Math.max(1, Number(cellMetrics?.cellWidth || 10));
  const ch = Math.max(1, Number(cellMetrics?.cellHeight || 15));
  const fontSize = Math.max(10, Number(cellMetrics?.fontSize || 14));
  const svgW = Math.max(1, contentCols * cw);
  const svgH = Math.max(1, plotRows * ch);
  const padR = Math.min(4, cw * 0.4);
  const usableW = Math.max(1, svgW - padR);
  const yTop = ch * 0.5;
  const yBot = (plotRows - 0.5) * ch;
  const ySpan = Math.max(1, yBot - yTop);
  const xAt = (ts) => Math.max(0, Math.min(usableW, ((ts - startTs) / totalSpanMs) * usableW));
  const yAt = (pct) => yTop + ((100 - Math.max(0, Math.min(100, pct))) / 100) * ySpan;

  const bucketMs = Math.max(60_000, Number(history?.bucketMs || 30 * 60 * 1000));
  const maxGapMs = Math.max(6 * 60 * 60 * 1000, bucketMs * 12);

  // Collect normalized, sorted 30-min points per engine
  const seriesByEng = {};
  const bucketMapByEng = {};
  let hasAnyData = false;
  if (showRemaining) {
    for (const eng of activeEngines) {
      const rawPts = Array.isArray(history?.engines?.[eng]) ? history.engines[eng] : [];
      const pts = [];
      const bmap = new Map();
      for (const pt of rawPts) {
        const ts = Number(pt?.ts || 0);
        const pct = Number(pt?.pct);
        if (!Number.isFinite(ts) || !Number.isFinite(pct)) continue;
        if (ts < startTs - bucketMs || ts > now + bucketMs) continue;
        const clamped = Math.max(0, Math.min(100, pct));
        pts.push({ ts, pct: clamped });
        bmap.set(Math.round(ts / bucketMs), clamped);
        hasAnyData = true;
      }
      pts.sort((a, b) => a.ts - b.ts);
      seriesByEng[eng] = pts;
      bucketMapByEng[eng] = bmap;
    }
  }

  const bgCol = palette.background || '#130e20';
  const lineCol = palette.line || '#452e5c';
  const mutedCol = palette.muted || '#9b83ad';
  const lblFontSize = Math.max(8, Math.min(10, fontSize - 4));

  const svgParts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}">`,
    `<rect width="${svgW}" height="${svgH}" fill="${bgCol}"/>`,
  ];

  // Horizontal dashed gridlines aligned to Y-axis labels (100%..0%)
  for (let r = 0; r < plotRows; r++) {
    const gy = ((r + 0.5) * ch).toFixed(1);
    svgParts.push(
      `<line x1="0" y1="${gy}" x2="${svgW}" y2="${gy}" stroke="${lineCol}" stroke-opacity="0.45" stroke-width="1" stroke-dasharray="3 3"/>`
    );
  }

  // Subtle vertical lines and bottom ticks at local midnight for each day (past + future)
  const tickBot = Math.min(svgH, yBot + Math.max(3, Math.round(ch * 0.3)));
  const midnightDates = [];
  const dayCursor = new Date(startTs);
  dayCursor.setHours(0, 0, 0, 0);
  if (dayCursor.getTime() <= startTs) dayCursor.setDate(dayCursor.getDate() + 1);
  while (dayCursor.getTime() <= endTs) {
    const t = dayCursor.getTime();
    midnightDates.push(t);
    const vx = xAt(t).toFixed(1);
    svgParts.push(
      `<line data-kind="day-grid" x1="${vx}" y1="${yTop.toFixed(1)}" x2="${vx}" y2="${yBot.toFixed(1)}" stroke="${lineCol}" stroke-opacity="0.38" stroke-width="1"/>`,
      `<line data-kind="day-tick" x1="${vx}" y1="${yBot.toFixed(1)}" x2="${vx}" y2="${tickBot.toFixed(1)}" stroke="${mutedCol}" stroke-opacity="0.55" stroke-width="1"/>`
    );
    dayCursor.setDate(dayCursor.getDate() + 1);
  }

  // Dashed vertical markers for each engine's expected limit reset date in matching curve color
  const resetMarkers = showRemaining
    ? activeEngines
        .map((eng, ei) => ({ eng, ei, resetAt: resetAtByEng[eng] || 0 }))
        .filter((m) => m.resetAt > now && m.resetAt <= endTs)
    : [];
  const resetXs = resetMarkers.map((m) => xAt(m.resetAt));
  for (let a = 0; a < resetXs.length; a++) {
    for (let b = a + 1; b < resetXs.length; b++) {
      if (Math.abs(resetXs[a] - resetXs[b]) < 2.5) {
        resetXs[a] = Math.max(1, resetXs[a] - 1.2);
        resetXs[b] = Math.min(usableW - 1, resetXs[b] + 1.2);
      }
    }
  }
  const resetTickBot = Math.min(svgH, yBot + Math.max(4, Math.round(ch * 0.36)));
  for (let mi = 0; mi < resetMarkers.length; mi++) {
    const { eng } = resetMarkers[mi];
    const color = engineColors[eng] || palette.foreground || '#eee2ee';
    const rx = resetXs[mi].toFixed(1);
    svgParts.push(
      `<line data-kind="reset-line" data-engine="${eng}" x1="${rx}" y1="${yTop.toFixed(1)}" x2="${rx}" y2="${yBot.toFixed(1)}" stroke="${color}" stroke-opacity="0.85" stroke-width="1.4" stroke-dasharray="3 3"/>`,
      `<line data-kind="reset-tick" data-engine="${eng}" x1="${rx}" y1="${yBot.toFixed(1)}" x2="${rx}" y2="${resetTickBot.toFixed(1)}" stroke="${color}" stroke-opacity="0.9" stroke-width="1.4"/>`
    );
  }

  // Rising per-user cumulative weekly limit share lines (0% -> consumed %)
  const fallbackColorMap = new Map();
  let anonColorIdx = 0;
  const colorForSeries = (key, isSelf) => {
    if (ownerColors?.has(key)) return ownerColors.get(key);
    if (isSelf === true) return selfColor || NODE_STATS_USER_COLORS[0];
    if (!fallbackColorMap.has(key)) {
      const pool =
        isSelf === false && Array.isArray(otherColors) && otherColors.length
          ? otherColors
          : isSelf === false
            ? NODE_STATS_USER_COLORS.slice(1)
            : NODE_STATS_USER_COLORS;
      fallbackColorMap.set(key, pool[anonColorIdx % pool.length]);
      anonColorIdx++;
    }
    return fallbackColorMap.get(key);
  };

  const endLabels = [];
  if (Array.isArray(userSeries) && userSeries.length) {
    // Draw non-self series first so self line renders cleanly on top
    const orderedSeries = [...userSeries].sort((a, b) => Number(Boolean(a?.self)) - Number(Boolean(b?.self)));
    for (const s of orderedSeries) {
      if (!s || !activeEngines.includes(s.engine) || !Array.isArray(s.segments) || !s.segments.length) continue;
      const seriesKey = String(s.owner ?? s.seriesId ?? '');
      const isSelfFlag = typeof s.self === 'boolean' ? s.self : undefined;
      const uColor = colorForSeries(seriesKey, isSelfFlag);
      const dashed = activeEngines.length > 1 && s.engine === 'agy' ? ' stroke-dasharray="4 2"' : '';
      const strokeOpacity = isSelfFlag === true ? '0.95' : isSelfFlag === false ? '0.68' : '0.86';
      const strokeWidth = isSelfFlag === true ? '1.6' : isSelfFlag === false ? '1.3' : '1.4';
      const idAttr =
        s.owner != null
          ? ` data-owner="${escSvg(s.owner)}"`
          : ` data-series="${escSvg(seriesKey)}"${s.self ? ' data-self="1"' : ''}`;
      let latestDrawnPt = null;
      for (const seg of s.segments) {
        if (!Array.isArray(seg) || seg.length < 2) continue;
        const pts = seg
          .filter((p) => Number.isFinite(Number(p?.ts)) && Number.isFinite(Number(p?.pct)))
          .filter((p) => p.ts >= startTs - bucketMs && p.ts <= now + bucketMs);
        if (pts.length < 2) continue;
        hasAnyData = true;
        const coords = pts
          .map((p) => {
            const px = xAt(p.ts);
            const py = Math.max(1.5, Math.min(svgH - 1.5, yAt(p.pct)));
            return `${px.toFixed(2)},${py.toFixed(2)}`;
          })
          .join(' ');
        svgParts.push(
          `<polyline data-kind="user-line"${idAttr} data-engine="${escSvg(s.engine)}" fill="none" stroke="${uColor}" stroke-opacity="${strokeOpacity}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"${dashed} points="${coords}"/>`
        );
        latestDrawnPt = pts[pts.length - 1];
      }
      if (latestDrawnPt && Number(s.currentPct || 0) > 0) {
        const lx = xAt(latestDrawnPt.ts);
        const ly = Math.max(1.5, Math.min(svgH - 1.5, yAt(latestDrawnPt.pct)));
        svgParts.push(
          `<circle data-kind="user-dot"${idAttr} data-engine="${escSvg(s.engine)}" cx="${lx.toFixed(2)}" cy="${ly.toFixed(2)}" r="${isSelfFlag === true ? '2.1' : '1.9'}" fill="${uColor}"/>`
        );
        const nameText = typeof userLabelFor === 'function' ? userLabelFor(seriesKey, s) : seriesKey;
        if (nameText) {
          const engTag = activeEngines.length > 1 ? `·${poolDisplayLabel(s.engine, true)}` : '';
          const pctText = s.currentPct < 1 ? '<1%' : `${Math.round(s.currentPct)}%`;
          endLabels.push({
            kind: 'user-label',
            idAttr,
            engine: s.engine,
            x: lx,
            y: ly,
            color: uColor,
            text: `${nameText}${engTag} ${pctText}`,
          });
        }
      }
    }
  }

  // Plot each engine's 30-min remaining-% curve with exact Y precision
  if (showRemaining) {
    for (let ei = 0; ei < activeEngines.length; ei++) {
      const eng = activeEngines[ei];
      const pts = seriesByEng[eng] || [];
      if (!pts.length) continue;
      const color = engineColors[eng] || palette.foreground || '#eee2ee';
      const otherEng = activeEngines.length > 1 ? activeEngines[ei === 0 ? 1 : 0] : null;
      const otherMap = otherEng ? bucketMapByEng[otherEng] : null;

      const ptY = (p) => {
        let py = yAt(p.pct);
        if (otherMap) {
          const otherPct = otherMap.get(Math.round(p.ts / bucketMs));
          if (otherPct !== undefined && Math.abs(otherPct - p.pct) <= 1.2) {
            py += ei === 0 ? 1.0 : -1.0;
          }
        }
        return Math.max(1.5, Math.min(svgH - 1.5, py));
      };

      const segments = [];
      let curSeg = [pts[0]];
      for (let i = 1; i < pts.length; i++) {
        if (pts[i].ts - pts[i - 1].ts <= maxGapMs) {
          curSeg.push(pts[i]);
        } else {
          segments.push(curSeg);
          curSeg = [pts[i]];
        }
      }
      segments.push(curSeg);

      let lastDrawn = null;
      for (let si = 0; si < segments.length; si++) {
        const seg = segments[si];
        if (seg.length >= 2) {
          const coords = seg.map((p) => `${xAt(p.ts).toFixed(2)},${ptY(p).toFixed(2)}`).join(' ');
          svgParts.push(
            `<polyline fill="none" stroke="${color}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" points="${coords}"/>`
          );
          if (si === segments.length - 1) {
            const last = seg[seg.length - 1];
            const lx = xAt(last.ts);
            const ly = ptY(last);
            svgParts.push(
              `<circle cx="${lx.toFixed(2)}" cy="${ly.toFixed(2)}" r="2.2" fill="${color}"/>`
            );
            lastDrawn = { x: lx, y: ly, pct: last.pct };
          }
        } else {
          const p = seg[0];
          const lx = xAt(p.ts);
          const ly = ptY(p);
          svgParts.push(
            `<circle cx="${lx.toFixed(2)}" cy="${ly.toFixed(2)}" r="2.4" fill="${color}"/>`
          );
          if (si === segments.length - 1) lastDrawn = { x: lx, y: ly, pct: p.pct };
        }
      }

      if (labelRemaining && lastDrawn) {
        const engTag = activeEngines.length > 1 ? `·${poolDisplayLabel(eng, true)}` : '';
        endLabels.push({
          kind: 'remaining-label',
          idAttr: '',
          engine: eng,
          x: lastDrawn.x,
          y: lastDrawn.y,
          color,
          text: `${remainingLabelPrefix}${engTag} ${Math.round(lastDrawn.pct)}%`,
        });
      }
    }
  }

  // Optional crisp labels for expected reset vertical lines
  if (showResetLabels && resetMarkers.length) {
    const placedReset = [];
    for (let mi = 0; mi < resetMarkers.length; mi++) {
      const { eng, resetAt } = resetMarkers[mi];
      const color = engineColors[eng] || palette.foreground || '#eee2ee';
      const rx = resetXs[mi];
      const dateStr = formatShortDate(resetAt);
      const text = activeEngines.length > 1
        ? `${poolDisplayLabel(eng, true)} ${dateStr}`
        : `сброс ${dateStr}`;
      const approxW = text.length * lblFontSize * 0.62;
      const roomLeft = rx >= approxW + 6;
      const tx = roomLeft ? rx - 3 : Math.min(usableW - 2, rx + 3);
      const anchor = roomLeft ? 'end' : 'start';
      let ly = Math.max(lblFontSize + 2, yTop + lblFontSize + 2);
      for (const prev of placedReset) {
        if (Math.abs(prev.tx - tx) < approxW + 12 && Math.abs(prev.ly - ly) < lblFontSize + 2) {
          ly = prev.ly + lblFontSize + 2;
        }
      }
      ly = Math.min(yBot - 2, ly);
      placedReset.push({ tx, ly });
      svgParts.push(
        `<text data-kind="reset-label" data-engine="${eng}" x="${tx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" fill="${color}" fill-opacity="0.92" stroke="${bgCol}" stroke-width="2.5" paint-order="stroke" font-family="monospace" font-size="${lblFontSize}">${escSvg(text)}</text>`
      );
    }
  }

  // Non-overlapping inline labels for active curves
  if (endLabels.length) {
    const minGapY = lblFontSize + 2;
    const topBound = Math.max(lblFontSize, yTop + 2);
    const botBound = Math.min(svgH - 2, yBot);
    endLabels.sort((a, b) => a.y - b.y);
    for (let i = 0; i < endLabels.length; i++) {
      const prevY = i > 0 ? endLabels[i - 1].placedY : -Infinity;
      endLabels[i].placedY = Math.max(
        topBound,
        Math.max(endLabels[i].y + lblFontSize * 0.32, prevY + minGapY)
      );
    }
    for (let i = endLabels.length - 1; i >= 0; i--) {
      const limitY = i < endLabels.length - 1 ? endLabels[i + 1].placedY - minGapY : botBound;
      if (endLabels[i].placedY > limitY) {
        endLabels[i].placedY = Math.max(topBound, limitY);
      }
    }
    for (const lbl of endLabels) {
      const roomRight = usableW - lbl.x >= 62;
      const tx = roomRight ? lbl.x + 4 : Math.max(2, lbl.x - 4);
      const anchor = roomRight ? 'start' : 'end';
      svgParts.push(
        `<text data-kind="${lbl.kind}"${lbl.idAttr} data-engine="${escSvg(lbl.engine)}" x="${tx.toFixed(1)}" y="${lbl.placedY.toFixed(1)}" text-anchor="${anchor}" fill="${lbl.color}" stroke="${bgCol}" stroke-width="2.5" paint-order="stroke" font-family="monospace" font-size="${lblFontSize}">${escSvg(lbl.text)}</text>`
      );
    }
  }

  if (!hasAnyData) {
    const emptyX = Math.max(10, svgW - plotW * cw * 0.5).toFixed(1);
    const emptyY = (svgH * 0.5 + 4).toFixed(1);
    const fallbackEmpty =
      emptyMessage ||
      (!showRemaining && !userSeries.length
        ? 'выбери линии в легенде ниже'
        : !activeEngines.length
          ? 'выбери движок'
          : 'ожидание данных о лимитах…');
    svgParts.push(
      `<text x="${emptyX}" y="${emptyY}" text-anchor="middle" fill="${mutedCol}" font-family="monospace" font-size="${Math.max(10, fontSize - 1)}">${escSvg(fallbackEmpty)}</text>`
    );
  }
  svgParts.push('</svg>');
  const svgDataUrl = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgParts.join(''));

  const chartItems = [
    {
      id: 'ch-svg',
      type: 'image',
      x: 0,
      y: 0,
      width: contentCols,
      height: plotRows,
      src: svgDataUrl,
      fit: 'fill',
      bg: palette.background,
      label: 'график недельных лимитов',
    },
  ];

  // Date labels aligned directly beneath local midnight day ticks
  const dateChars = new Array(contentCols).fill(' ');
  const minLabelGap = Math.max(8, Math.floor(plotW / 5));
  let lastPlacedCol = Infinity;
  let placedCount = 0;
  for (let i = midnightDates.length - 1; i >= 0; i--) {
    const t = midnightDates[i];
    const label = formatShortDate(t);
    if (!label) continue;
    const centerCol = xAt(t) / cw;
    const c = Math.round(centerCol - label.length / 2);
    if (c < 0 || c + label.length > contentCols) continue;
    if (lastPlacedCol - c < minLabelGap || lastPlacedCol - (c + label.length) < 2) continue;
    for (let k = 0; k < label.length; k++) {
      dateChars[c + k] = label[k];
    }
    lastPlacedCol = c;
    placedCount++;
  }
  if (!placedCount) {
    const tickStep = Math.max(10, Math.floor(plotW / 4));
    for (let c = contentCols - 5; c >= 0; c -= tickStep) {
      const label = formatShortDate(startTs + (c + 2.5) * colMs);
      for (let k = 0; k < label.length && c + k < contentCols; k++) {
        dateChars[c + k] = label[k];
      }
    }
  }
  chartItems.push({
    id: 'ch-dates',
    type: 'text',
    x: 0,
    y: plotRows,
    width: contentCols,
    text: dateChars.join(''),
    color: palette.muted,
  });

  items.push({
    id: scrollId,
    type: 'scroll',
    axis: 'x',
    x: plotX,
    y: y + 1,
    width: plotW,
    height: plotRows + 2,
    contentCols,
    label: 'график недельных лимитов',
    items: chartItems,
  });
}
