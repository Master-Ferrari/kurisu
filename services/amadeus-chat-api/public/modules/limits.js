import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import {
  calcQuotaBudget,
  formatAgyGroup,
  formatBytes,
  formatDateTimeFull,
  formatQuotaBudget,
  formatResetCompact,
  formatTokensShort,
  parseQuotaWindow,
  quotaBar,
  quotaBudgetColor,
  quotaColor,
} from './formatters.js?v=3.0.7';
import { buildLimitChartPlot, poolDisplayLabel } from './limit-chart.js?v=1.0.2';
import { actionButton } from './ui-actions.js';

export const GROQ_NODE_ID = 'groq';
export const GROQ_LIMITS_NODE = Object.freeze({
  id: GROQ_NODE_ID,
  name: 'groq',
  online: true,
  engines: Object.freeze([]),
  virtual: true,
});

export function withGroqLimitsNode(nodes = [], restricted = false) {
  const list = Array.isArray(nodes) ? nodes.filter(Boolean) : [];
  if (restricted) return list;
  if (list.some(n => n.id === GROQ_NODE_ID)) return list;
  return [...list, GROQ_LIMITS_NODE];
}

// A request belongs to one modal and one selection. Late replies from another
// node must never replace the values under the current header.
export async function loadNodeLimits({ state, api, draw }, force = false) {
  const modal = state.modal;
  if (modal?.kind !== 'limits') return;
  const lim = state.limits;
  const request = lim.reqId = (lim.reqId || 0) + 1;
  const current = () => state.modal === modal && lim.reqId === request;
  const restricted = Boolean(state.me?.limitsRestricted);
  const data = lim.data = { restricted };
  const sources = lim.sources = {};
  lim.loading = true;
  lim.error = '';

  if (!modal.nodes || force) {
    lim.discovering = true;
    draw();
    try {
      const { nodes } = await api('/app/api/nodes');
      if (!current()) return;
      modal.nodes = nodes;
      state.nodes = nodes;
    } catch {
      if (!current()) return;
      lim.error = 'не удалось обновить список нод';
      modal.nodes = modal.nodes || state.nodes || [];
    }
  }
  lim.discovering = false;
  const isGroq = !restricted && modal.nodeId === GROQ_NODE_ID;
  const node = isGroq
    ? GROQ_LIMITS_NODE
    : (modal.nodes.find(n => n.id === modal.nodeId) || modal.nodes.find(n => n.online && n.mine) || modal.nodes.find(n => n.online) || modal.nodes.find(n => n.mine) || modal.nodes[0]);
  modal.nodeId = node?.id;
  const active = ['personal'];
  if (!restricted) {
    if (isGroq) {
      data.codex = { enabled: false };
      data.agy = { enabled: false };
      data.claude = { enabled: false };
      sources.codex = 'disabled';
      sources.agy = 'disabled';
      sources.claude = 'disabled';
      active.push('groq');
    } else {
      for (const engine of ['codex', 'agy', 'claude']) {
        const enabled = node?.engines.includes(engine) ?? false;
        data[engine] = { enabled };
        if (enabled && node.online) active.push(engine);
        else sources[engine] = 'disabled';
      }
      if (node && !node.online) lim.error = 'нода ' + (node.name || node.id) + ' недоступна';
      else if (active.includes('codex') || active.includes('agy') || active.includes('claude')) active.push('history');
    }
  }
  for (const source of active) sources[source] = 'loading';
  draw();

  await Promise.all(active.map(async source => {
    const perNode = source === 'codex' || source === 'agy' || source === 'claude' || source === 'history';
    const query = new URLSearchParams({ source });
    if (perNode) query.set('nodeId', node.id);
    if (force) query.set('refresh', '1');
    try {
      const result = await api('/app/api/limits?' + query);
      if (!current()) return;
      if (result.restricted) data.restricted = true;
      // A Core predating node-aware limits always returns nd1.
      if (perNode && !result.restricted && (result.nodeId ?? 'nd1') !== node.id) {
        throw new Error('сервер не подтвердил ноду для лимитов');
      }
      if (source === 'history') {
        if (!result.restricted && result.history) {
          if (!data.history || Number(result.history.now || 0) >= Number(data.history.now || 0)) {
            data.history = result.history;
          }
        }
      } else {
        data[source] = result[source] ?? null;
        if ((source === 'codex' || source === 'agy' || source === 'claude') && !result.restricted && result.history) {
          data.history = result.history;
        }
      }
      if (source === 'groq' && !result.restricted) {
        data.whisper = result.groq?.whisper ?? result.whisper ?? null;
      }
      if (source === 'personal' && !result.restricted) data.tts = result.tts ?? null;
      data.updatedAt = Math.max(Number(data.updatedAt || 0), Number(result.updatedAt || Date.now()));
      sources[source] = 'done';
    } catch (err) {
      if (!current()) return;
      if (source !== 'history') {
        data[source] = { ok: false, error: err?.message || 'ошибка подключения' };
      }
      sources[source] = 'error';
    } finally {
      if (current()) {
        lim.loading = active.some(key => sources[key] === 'loading');
        draw();
      }
    }
  }));
}

const isChromaticHex = (hex) => {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || '').trim());
  if (!match) return false;
  const r = parseInt(match[1], 16);
  const g = parseInt(match[2], 16);
  const b = parseInt(match[3], 16);
  return Math.max(r, g, b) - Math.min(r, g, b) >= 24;
};

function pickChartSelfColor(palette) {
  const light = String(palette?.light || '').trim();
  const fg = String(palette?.foreground || '').trim();
  if (light && light.toLowerCase() !== fg.toLowerCase() && isChromaticHex(light)) {
    return light;
  }
  return palette?.amber || palette?.green || light || fg;
}

const CLAUDE_GROUP_RE = /(?:claude|opus|sonnet|haiku|gpt|openai)/i;

function extractLiveResetAt(d, now = Date.now()) {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const WEEKLY_MIN = 6 * DAY_MS;
  const isWeekly = (entry) => {
    const dur = parseQuotaWindow(entry?.label).durationMs;
    if (dur >= WEEKLY_MIN) return true;
    if (dur > 0 && dur < WEEKLY_MIN) return false;
    const r = Number(entry?.resetAt || 0);
    return Number.isFinite(r) && r - now > DAY_MS;
  };
  const out = {};
  if (d?.codex?.ok) {
    const wins = Array.isArray(d.codex.providers?.[0]?.windows) ? d.codex.providers[0].windows : [];
    const weekly = wins.find(isWeekly) || (wins.length >= 2 ? wins[1] : wins[0]);
    const r = Number(weekly?.resetAt || 0);
    if (Number.isFinite(r) && r > now) out.codex = r;
  }
  if (d?.claude?.ok) {
    const wins = Array.isArray(d.claude.providers?.[0]?.windows) ? d.claude.providers[0].windows : [];
    const weekly = wins.find(isWeekly) || (wins.length >= 2 ? wins[1] : wins[0]);
    const r = Number(weekly?.resetAt || 0);
    if (Number.isFinite(r) && r > now) out.claude = r;
  }
  if (d?.agy?.ok) {
    const items = Array.isArray(d.agy.items) ? d.agy.items : [];
    const gem = items.filter((it) => !CLAUDE_GROUP_RE.test(String(it?.group || '')));
    const weekly = gem.filter(isWeekly);
    const pool = weekly.length ? weekly : gem;
    let best = null;
    for (const it of pool) {
      const pct = Number(it?.remainingPercent);
      const r = Number(it?.resetAt || 0);
      if (!Number.isFinite(pct) || !Number.isFinite(r) || r <= now) continue;
      if (!best || pct < best.pct) best = { pct, resetAt: r };
    }
    if (best) out.agy = best.resetAt;
  }
  return out;
}

export function buildLimitsModal({ state, draw, loadLimits, nodeMenu, modalCloseBtn, getCellMetrics }, m) {
  const maxW = Math.min(state.cols - (state.cols < 46 ? 2 : 4), 72);
  const maxBodyW = Math.max(16, maxW - 6);
  const rawNodes = m.nodes || state.nodes || [];
  const lim = state.limits;
  const d = lim.data;
  const srcState = lim.sources || {};
  const restricted = Boolean(state.me?.limitsRestricted || d?.restricted || d?.personal?.personalLimits?.enabled);
  const isGroqNode = !restricted && m.nodeId === GROQ_NODE_ID;
  const modalNodes = rawNodes.length
    ? withGroqLimitsNode(rawNodes, restricted)
    : (isGroqNode ? withGroqLimitsNode([], restricted) : []);
  const node = isGroqNode
    ? modalNodes.find(n => n.id === GROQ_NODE_ID)
    : (modalNodes.find(n => n.id === m.nodeId && n.id !== GROQ_NODE_ID) ||
        modalNodes.find(n => n.id !== GROQ_NODE_ID && n.online) ||
        modalNodes.find(n => n.id !== GROQ_NODE_ID) ||
        modalNodes[0]);
  const activeNodeId = isGroqNode ? GROQ_NODE_ID : node?.id;

  const topItems = [];
  let topSy = 0;
  const meItems = [];
  let meSy = 0;

  const pushTopRich = (id, runs) => {
    topItems.push({ id, type: 'rich', x: 1, y: topSy++, width: maxBodyW, runs });
  };
  const pushTopText = (id, text, color = PALETTE.foreground) => {
    topItems.push({ id, type: 'text', x: 1, y: topSy++, width: maxBodyW, text: fitText(text, maxBodyW, true), color });
  };
  const pushTopWrapped = (idPrefix, prefix, text, color = PALETTE.dim) => {
    const lines = wrapWords(String(text || ''), Math.max(10, maxBodyW - textWidth(prefix)));
    lines.forEach((line, idx) => {
      const pre = idx === 0 ? prefix : '  ';
      pushTopText(idx === 0 ? idPrefix : `${idPrefix}-${idx}`, pre + line, color);
    });
  };
  const pushMeRich = (id, runs) => {
    meItems.push({ id, type: 'rich', x: 1, y: meSy++, width: maxBodyW, runs });
  };
  const pushMeText = (id, text, color = PALETTE.foreground) => {
    meItems.push({ id, type: 'text', x: 1, y: meSy++, width: maxBodyW, text: fitText(text, maxBodyW, true), color });
  };

  const compact = maxBodyW < 48;
  const rowIndent = compact ? 1 : 2;
  const colGap = compact ? 1 : 2;
  const col1W = compact ? 7 : 8;
  const col3W = 11;
  const col4W = 4;
  const fixedW = rowIndent + col1W + colGap + 5 + colGap + col3W + colGap + col4W;
  const splitQuota = maxBodyW < fixedW + 2;
  const barW = Math.min(12, maxBodyW - (splitQuota ? rowIndent + col1W + colGap + 5 : fixedW));
  const col2W = barW + 5;
  const indentStr = ' '.repeat(rowIndent);
  const gapStr = ' '.repeat(colGap);

  const pushColsHeader = () => {
    if (splitQuota) {
      pushTopText('lm-cols-hdr', ' период  остаток', PALETTE.dim);
      pushTopText('lm-cols-reset', fitText('сброс', col3W, true).padEnd(col3W, ' ') + gapStr + 'темп', PALETTE.dim);
      return;
    }
    pushTopRich('lm-cols-hdr', [
      {
        text:
          indentStr +
          fitText('период', col1W, true).padEnd(col1W, ' ') +
          gapStr +
          fitText('остаток', col2W, true).padEnd(col2W, ' ') +
          gapStr +
          fitText('сброс', col3W, true).padEnd(col3W, ' ') +
          gapStr +
          fitText('темп', col4W, true),
        color: PALETTE.dim,
      },
    ]);
  };

  const pushQuotaRow = (id, rawLabel, remPct, resetAt, { windowId = '', durationMs = 0 } = {}) => {
    const pct = Math.max(0, Math.min(100, Math.round(Number(remPct || 0))));
    const parsed = parseQuotaWindow(rawLabel, windowId);
    const durMs = durationMs > 0 ? durationMs : parsed.durationMs;
    const col = quotaColor(pct);
    const lbl = fitText(parsed.label, col1W, true).padEnd(col1W, ' ');
    const bar = quotaBar(pct, barW);
    const pctStr = `${String(pct).padStart(3, ' ')}%`;
    const rst = fitText(formatResetCompact(resetAt), col3W, true).padEnd(col3W, ' ');
    const budget = calcQuotaBudget(pct, resetAt, durMs);
    const budgetStr = formatQuotaBudget(budget);
    const budgetCol = quotaBudgetColor(budget);
    const remaining = [
      { text: indentStr + lbl + gapStr, color: PALETTE.muted },
      { text: bar, color: col },
      { text: ` ${pctStr}`, color: col },
    ];
    const reset = [
      { text: (splitQuota ? '' : gapStr) + rst + gapStr, color: PALETTE.dim },
      { text: budgetStr, color: budgetCol },
    ];
    pushTopRich(id, splitQuota ? remaining : [...remaining, ...reset]);
    if (splitQuota) pushTopRich(id + '-reset', reset);
  };

  const codexEnabled = !isGroqNode && node?.online !== false && state.me?.codexEnabled !== false && d?.codex?.enabled !== false;
  const agyEnabled = !isGroqNode && node?.online !== false && Boolean(state.me?.agyEnabled) && d?.agy?.enabled !== false;
  const claudeEnabled = !isGroqNode && node?.online !== false && Boolean(state.me?.claudeEnabled) && d?.claude?.enabled !== false;

  if (lim.error) pushTopText('lm-error', lim.error, PALETTE.muted);
  pushColsHeader();
  topSy++;

  if (restricted) {
    pushTopRich('lm-h-pl', [{ text: 'личный лимит', color: PALETTE.foreground }]);
    if (srcState.personal === 'loading') {
      pushTopText('lm-pl-load', '  загрузка личных лимитов…', PALETTE.muted);
    } else if (d?.personal?.personalLimits?.windows?.length) {
      const pl = d.personal.personalLimits;
      pl.windows.forEach((win, wi) => {
        pushQuotaRow(`lm-pl-${wi}`, win.label, win.remainingPercent, win.resetAt, { windowId: win.id });
      });
      if (!pl.allowExpensive) {
        pushTopText('lm-pl-exp', '  дорогие модели и сверхвысокий effort: выкл', PALETTE.dim);
      }
    } else {
      pushTopText('lm-pl-err', '  не удалось загрузить личный лимит', PALETTE.dim);
    }
  } else if (isGroqNode) {
    const groq = d?.groq;
    const gLlm = groq?.llm;
    const wh = groq?.whisper || d?.whisper;

    // 1. Groq LLM
    if (srcState.groq === 'loading') {
      pushTopRich('lm-h-groq-llm', [{ text: 'groq llm', color: PALETTE.foreground }]);
      pushTopText('lm-gl-load', '  подключение к groq llm…', PALETTE.muted);
    } else if (gLlm?.items?.length) {
      gLlm.items.forEach((item, mi) => {
        if (mi > 0) topSy++;
        pushTopRich(`lm-gl-m-${mi}`, [{ text: `groq llm · ${String(item.model).toLowerCase()}`, color: PALETTE.foreground }]);
        (item.windows || []).forEach((win, wi) => {
          pushQuotaRow(`lm-gl-${mi}-${wi}`, win.label, win.remainingPercent, win.resetAt, { windowId: win.id });
        });
        if (!item.ok && item.error) {
          pushTopText(`lm-gl-err-${mi}`, '  ' + item.error, PALETTE.dim);
        }
      });
      const tracked = new Set(gLlm.items.map(i => i.model));
      const others = (gLlm.availableModels || []).filter(id => !tracked.has(id)).map(id => String(id).toLowerCase());
      if (others.length) {
        topSy++;
        pushTopWrapped('lm-gl-avail', '  другие: ', others.join(', '), PALETTE.dim);
      }
    } else if (gLlm?.ok) {
      pushTopRich('lm-h-groq-llm', [{ text: 'groq llm', color: PALETTE.foreground }]);
      pushTopText('lm-gl-empty', '  запросов ещё не было', PALETTE.muted);
      if (gLlm.availableModels?.length) {
        pushTopWrapped(
          'lm-gl-avail',
          '  модели: ',
          gLlm.availableModels.map(id => String(id).toLowerCase()).join(', '),
          PALETTE.dim
        );
      }
    } else {
      pushTopRich('lm-h-groq-llm', [{ text: 'groq llm', color: PALETTE.foreground }]);
      pushTopText('lm-gl-err', '  ' + (gLlm?.error || groq?.error || 'нет данных о лимитах groq llm'), PALETTE.dim);
    }
    topSy++;

    // 2. Groq Whisper STT
    const whModelTag = wh?.model ? ` · ${String(wh.model).toLowerCase()}` : ' · whisper-large-v3';
    pushTopRich('lm-h-whisper', [{ text: `groq whisper${whModelTag}`, color: PALETTE.foreground }]);
    if (srcState.groq === 'loading' || srcState.whisper === 'loading') {
      pushTopText('lm-wh-load', '  подключение к groq whisper…', PALETTE.muted);
    } else if (wh?.ok && wh.windows?.length) {
      wh.windows.forEach((win, wi) => {
        pushQuotaRow(`lm-wh-${wi}`, win.label, win.remainingPercent, win.resetAt);
      });
    } else if (wh?.provider === 'local') {
      pushTopText('lm-wh-loc', `  локальный режим: ${wh.model || 'faster-whisper small'}`, PALETTE.muted);
    } else {
      pushTopText('lm-wh-err', '  ' + (wh?.error || 'нет данных о лимитах whisper'), PALETTE.dim);
    }
  } else {
    let hasSection = false;
    // 1. Codex / OpenAI
    if (codexEnabled) {
      const codexProv = d?.codex?.providers?.[0];
      const planSuffix = codexProv?.plan ? ` · ${String(codexProv.plan).toLowerCase()}` : '';
      pushTopRich('lm-h-codex', [{ text: `codex${planSuffix}`, color: PALETTE.foreground }]);
      if (srcState.codex === 'loading') {
        pushTopText('lm-cx-load', '  подключение к codex…', PALETTE.muted);
      } else if (d?.codex?.ok && codexProv?.windows?.length) {
        codexProv.windows.forEach((win, wi) => {
          pushQuotaRow(`lm-cx-${wi}`, win.label, win.remainingPercent, win.resetAt);
        });
      } else {
        pushTopText('lm-cx-err', '  ' + (d?.codex?.error || 'нет данных о лимитах codex'), PALETTE.dim);
      }
      hasSection = true;
    }

    // 2. Antigravity
    if (agyEnabled) {
      if (hasSection) topSy++;
      if (srcState.agy === 'loading') {
        pushTopRich('lm-h-agy', [{ text: 'antigravity', color: PALETTE.foreground }]);
        pushTopText('lm-ag-load', '  подключение к antigravity…', PALETTE.muted);
      } else if (d?.agy?.ok && d.agy.items?.length) {
        const byGroup = new Map();
        for (const it of d.agy.items) {
          if (!byGroup.has(it.group)) byGroup.set(it.group, []);
          byGroup.get(it.group).push(it);
        }
        let gi = 0;
        for (const [grp, list] of byGroup) {
          if (gi > 0) topSy++;
          const gLabel = formatAgyGroup(grp);
          const gTitle = gLabel ? `antigravity · ${gLabel}` : 'antigravity';
          pushTopRich(`lm-ag-g-${gi}`, [{ text: gTitle, color: PALETTE.foreground }]);
          list.forEach((it, ii) => {
            pushQuotaRow(`lm-ag-${gi}-${ii}`, it.label, it.remainingPercent, it.resetAt);
          });
          gi++;
        }
      } else {
        pushTopRich('lm-h-agy', [{ text: 'antigravity', color: PALETTE.foreground }]);
        pushTopText('lm-ag-err', '  ' + (d?.agy?.error || 'не удалось получить лимиты antigravity'), PALETTE.dim);
      }
      hasSection = true;
    }

    // 3. Claude Code
    if (claudeEnabled) {
      if (hasSection) topSy++;
      const claudeProv = d?.claude?.providers?.[0];
      const planSuffix = claudeProv?.plan ? ` · ${String(claudeProv.plan).toLowerCase()}` : '';
      pushTopRich('lm-h-claude', [{ text: `claude${planSuffix}`, color: PALETTE.foreground }]);
      if (srcState.claude === 'loading') {
        pushTopText('lm-cl-load', '  подключение к claude…', PALETTE.muted);
      } else if (d?.claude?.ok && claudeProv?.windows?.length) {
        claudeProv.windows.forEach((win, wi) => {
          pushQuotaRow(`lm-cl-${wi}`, win.label, win.remainingPercent, win.resetAt);
        });
      } else {
        pushTopText('lm-cl-err', '  ' + (d?.claude?.error || 'нет данных о лимитах claude'), PALETTE.dim);
      }
      hasSection = true;
    }

    if (!hasSection && !lim.error) {
      pushTopText('lm-node-empty', '  нет подключённых движков на этой ноде', PALETTE.dim);
    }

    if (state.me?.allowExpensiveModels === false) {
      topSy++;
      pushTopText('lm-mod-rest', '  дорогие модели и сверхвысокий effort: выкл', PALETTE.dim);
    }
  }

  // Personal usage statistics (always below the box divider)
  const meTag = state.me?.username || state.me?.owner || '';
  pushMeRich('lm-h-me', [{ text: `личная статистика${meTag ? ` · ${meTag}` : ''}`, color: PALETTE.foreground }]);
  if (srcState.personal === 'loading') {
    pushMeText('lm-me-load', '  подключение к статистике…', PALETTE.muted);
  } else if (d?.personal) {
    const p = d.personal;
    const meLblW = compact ? 7 : 10;
    const meValW = compact ? 8 : 10;
    const pushPersonalRow = (
      id,
      label,
      value,
      detail = '',
      { labelColor = PALETTE.muted, valueColor = PALETTE.foreground, detailColor = PALETTE.dim } = {}
    ) => {
      const lblStr = fitText(label, meLblW, true).padEnd(meLblW, ' ');
      const valRaw = String(value ?? '');
      const runs = [{ text: indentStr + lblStr + gapStr, color: labelColor }];
      if (detail) {
        const valPad = valRaw + ' '.repeat(Math.max(0, meValW - textWidth(valRaw)));
        const usedW = rowIndent + meLblW + colGap + textWidth(valPad) + colGap;
        const detRoom = Math.max(6, maxBodyW - usedW);
        runs.push({ text: valPad, color: valueColor });
        runs.push({ text: gapStr + fitText(detail, detRoom, true), color: detailColor });
      } else {
        const valRoom = Math.max(8, maxBodyW - (rowIndent + meLblW + colGap));
        runs.push({ text: fitText(valRaw, valRoom, true), color: valueColor });
      }
      pushMeRich(id, runs);
    };

    pushPersonalRow(
      'lm-me-tok',
      'токены',
      formatTokensShort(p.totalTokens),
      `вх ${formatTokensShort(p.inputTokens)} · исх ${formatTokensShort(p.outputTokens)}`,
      { valueColor: PALETTE.green }
    );

    const totalSessions = Number(p.sessionsCount || 0);
    const totalMessages = Number(p.messagesCount || 0);
    const agySessions = Number(p.agySessionsCount || 0);
    const agyMessages = Number(p.agyMessagesCount || 0);
    const claudeSessions = Number(p.claudeSessionsCount || 0);
    const claudeMessages = Number(p.claudeMessagesCount || 0);
    const codexSessions = Math.max(0, totalSessions - agySessions - claudeSessions);
    const codexMessages = Math.max(0, totalMessages - agyMessages - claudeMessages);

    pushPersonalRow('lm-me-cnt', 'диалоги', `${totalSessions} чат.`, `${totalMessages} сообщ.`);
    const activeKinds = [
      (state.me?.codexEnabled !== false || codexSessions > 0) && 'codex',
      (state.me?.agyEnabled || agySessions > 0) && 'agy',
      (state.me?.claudeEnabled || claudeSessions > 0) && 'claude',
    ].filter(Boolean);
    if (activeKinds.length >= 2) {
      const subIndent = compact ? ' ' : '  ';
      if (activeKinds.includes('codex')) {
        pushPersonalRow('lm-me-cx', `${subIndent}codex`, `${codexSessions} чат.`, `${codexMessages} сообщ.`, {
          labelColor: PALETTE.dim,
          valueColor: PALETTE.muted,
        });
      }
      if (activeKinds.includes('agy')) {
        pushPersonalRow('lm-me-ag', `${subIndent}agy`, `${agySessions} чат.`, `${agyMessages} сообщ.`, {
          labelColor: PALETTE.dim,
          valueColor: PALETTE.muted,
        });
      }
      if (activeKinds.includes('claude')) {
        pushPersonalRow('lm-me-cl', `${subIndent}claude`, `${claudeSessions} чат.`, `${claudeMessages} сообщ.`, {
          labelColor: PALETTE.dim,
          valueColor: PALETTE.muted,
        });
      }
    }

    const usedBytes = Number(p.storageUsedBytes || 0);
    const quotaBytes = Number(p.storageQuotaBytes || 0);
    const diskPct = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0;
    const diskColor = diskPct >= 90 ? PALETTE.negative : diskPct >= 70 ? PALETTE.amber : PALETTE.foreground;
    pushPersonalRow(
      'lm-me-disk',
      compact ? 'диск' : 'хранилище',
      formatBytes(usedBytes),
      quotaBytes > 0 ? `из ${formatBytes(quotaBytes)} · ${diskPct}%` : '',
      { valueColor: diskColor }
    );

    pushPersonalRow(
      'lm-me-act',
      compact ? 'активн.' : 'активность',
      formatDateTimeFull(p.lastActiveAt).replace(',', ''),
      '',
      { valueColor: PALETTE.dim }
    );
  } else {
    pushMeText('lm-me-err', '  не удалось загрузить статистику', PALETTE.dim);
  }
  if (d?.updatedAt && !lim.loading) {
    meSy++;
    pushMeText('lm-upd', `обновлено: ${formatDateTimeFull(d.updatedAt).replace(',', '')}`, PALETTE.dim);
  }

  if (lim.discovering) {
    topItems.length = 0;
    topSy = 0;
    meItems.length = 0;
    meSy = 0;
    pushTopText('lm-load', 'загрузка лимитов…', PALETTE.muted);
  }

  const allItems = [...topItems, ...meItems];
  let maxContentW = 0;
  for (const it of allItems) {
    const tw = it.runs
      ? it.runs.reduce((acc, r) => acc + textWidth(r.text), 0)
      : textWidth(it.text || '');
    const needed = (it.x - 1) + tw;
    if (needed > maxContentW) maxContentW = needed;
  }
  const w = Math.min(maxW, Math.max(46, maxContentW + 6));
  const scrollW = w - 4;
  const bodyW = scrollW - 2;
  for (const it of allItems) {
    if (it.type === 'rich' || it.type === 'text') it.width = bodyW;
  }

  const allChartEngines = !restricted && !isGroqNode && !lim.discovering && node?.online !== false
    ? ['codex', 'agy', 'claude'].filter(e => (e === 'codex' ? codexEnabled : e === 'claude' ? claudeEnabled : agyEnabled))
    : [];
  if (m._chartEnginesNodeId !== activeNodeId || !allChartEngines.includes(m.chartEngine)) {
    m._chartEnginesNodeId = activeNodeId;
    const activeSessEngine = state.sessions?.find(s => s.key === state.activeKey)?.engine;
    m.chartEngine = allChartEngines.includes(activeSessEngine)
      ? activeSessEngine
      : (allChartEngines[0] || '');
  }
  const activeChartEngines = m.chartEngine ? [m.chartEngine] : [];

  const maxH = Math.max(12, state.rows - 4);
  const plotRows = maxH >= 24 ? 5 : maxH >= 19 ? 4 : maxH >= 16 ? 3 : 0;
  const hasChart = allChartEngines.length > 0 && meItems.length > 0 && !lim.discovering && plotRows > 0;

  let h, topScrollH, meScrollH, chartTopDivY = 0, chartBotDivY = 0, meScrollY = 0;
  let dividers = [];
  if (lim.discovering || !meItems.length) {
    topScrollH = Math.max(6, Math.min(maxH - 4, topSy));
    h = Math.max(10, Math.min(maxH, topScrollH + 4));
    meScrollH = 0;
  } else if (hasChart) {
    const topRows = Math.max(2, topSy);
    const meRows = Math.max(2, meSy);
    const chartOverhead = plotRows + 9;
    const idealH = topRows + meRows + chartOverhead;
    if (idealH <= maxH) {
      topScrollH = topRows;
      meScrollH = meRows;
      h = idealH;
    } else {
      h = maxH;
      const avail = Math.max(4, h - chartOverhead);
      const minTop = Math.min(topRows, Math.max(2, Math.floor(avail * 0.55)));
      meScrollH = Math.min(meRows, Math.max(2, avail - minTop));
      topScrollH = Math.max(2, avail - meScrollH);
    }
    chartTopDivY = 3 + topScrollH;
    chartBotDivY = chartTopDivY + plotRows + 2;
    meScrollY = chartBotDivY + 2;
    dividers = [chartTopDivY, chartBotDivY];
  } else {
    const topRows = Math.max(2, topSy);
    const meRows = Math.max(2, meSy);
    const idealH = topRows + meRows + 7;
    if (idealH <= maxH) {
      topScrollH = topRows;
      meScrollH = meRows;
      h = idealH;
    } else {
      h = maxH;
      const avail = Math.max(4, h - 7);
      const minTop = Math.min(topRows, Math.max(3, Math.floor(avail * 0.45)));
      meScrollH = Math.min(meRows, Math.max(2, avail - minTop));
      topScrollH = Math.max(2, avail - meScrollH);
    }
    const splitDivY = 3 + topScrollH;
    meScrollY = splitDivY + 2;
    dividers = [splitDivY];
  }

  const chartItems = [];
  if (hasChart) {
    let cx = 2;
    if (allChartEngines.length > 1) {
      const activeEng = m.chartEngine || allChartEngines[0];
      const fullText = `[график: ${activeEng}]`;
      const shortText = `[${poolDisplayLabel(activeEng, true)}]`;
      const text = textWidth(fullText) + 4 <= w ? fullText : shortText;
      const btnW = textWidth(text);
      if (cx + btnW <= w - 2) {
        chartItems.push({
          id: 'lm-eng-toggle',
          type: 'button',
          x: cx,
          y: chartTopDivY,
          width: btnW,
          text,
          color: PALETTE.muted,
          bg: PALETTE.background,
          label: 'переключить движок графика',
          onActivate: () => {
            const idx = allChartEngines.indexOf(activeEng);
            m.chartEngine = allChartEngines[(idx + 1) % allChartEngines.length];
            m._lastChartScrollKey = '';
            draw();
          },
        });
        cx += btnW + 1;
      }
    } else {
      const lbl = 'график';
      const lblW = textWidth(lbl);
      chartItems.push({
        id: 'lm-ch-title',
        type: 'text',
        x: cx,
        y: chartTopDivY,
        width: lblW,
        text: lbl,
        color: PALETTE.muted,
        bg: PALETTE.background,
      });
      cx += lblW + 1;
    }
    const legendMinX = Math.max(4, cx + 1);
    const rawSelfNick = String(state.me?.username || state.me?.owner || '').trim().replace(/^@+/, '');
    const selfNick = rawSelfNick
      ? (rawSelfNick.length > 14 ? rawSelfNick.slice(0, 13) + '…' : rawSelfNick)
      : 'я';
    const otherPalette = [PALETTE.muted, PALETTE.placeholder || PALETTE.dim, PALETTE.dim].filter(Boolean);
    const metrics = typeof getCellMetrics === 'function'
      ? getCellMetrics()
      : { cellWidth: 10, cellHeight: 15, fontSize: 14 };
    buildLimitChartPlot(chartItems, {
      prefix: 'lm-ch',
      scrollId: 'lm-chart-scroll',
      x: 0,
      y: chartTopDivY,
      w,
      plotRows,
      engines: activeChartEngines,
      allEngines: activeChartEngines,
      history: d?.history || null,
      legendRight: w - 2,
      legendMinX,
      showLegend: false,
      showRemaining: true,
      labelRemaining: true,
      remainingLabelPrefix: 'лимит',
      remainingColor: PALETTE.foreground,
      selfColor: pickChartSelfColor(PALETTE),
      otherColors: otherPalette,
      showResetLabels: true,
      resetAtFallback: extractLiveResetAt(d),
      userSeries: Array.isArray(d?.history?.userSeries) ? d.history.userSeries : [],
      userLabelFor: (_key, series) => (series?.self ? selfNick : null),
      palette: PALETTE,
      cellMetrics: metrics,
      emptyMessage: srcState.history === 'loading' ? 'загрузка графика…' : null,
      scrollKeyPrefix: `${activeNodeId || ''}:${m.chartEngine || ''}`,
      onScrollKey: (key) => {
        m._desiredChartScrollKey = key;
      },
    });
  } else {
    m._desiredChartScrollKey = '';
  }

  const x = Math.floor((state.cols - w) / 2);
  const y = Math.floor((state.rows - h) / 2);

  const picker = nodeMenu(modalNodes, activeNodeId, id => {
    m.nodeId = id;
    m._lastChartScrollKey = '';
    m._desiredChartScrollKey = '';
    return loadLimits();
  }, w < 40);
  const pickerRoom = picker ? picker.width + 1 : 0;
  const lmRefRight = Math.max(5, w - 8);
  const lmRefBtn = actionButton('refresh', {
    id: 'lm-ref',
    x: 0,
    y: 0,
    room: Math.max(3, lmRefRight - pickerRoom - 21),
    onActivate: () => { if (!lim.loading) loadLimits(true); },
  });
  lmRefBtn.x = Math.max(2, lmRefRight - textWidth(lmRefBtn.text));
  lmRefBtn.bg = PALETTE.background;
  lmRefBtn.label = 'обновить лимиты';
  const pickerX = lmRefBtn.x - pickerRoom;
  const title = fitText(pickerX >= 20 ? 'лимиты и расход' : 'лимиты', pickerX - 5, true);

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: 'лимиты и расход',
    onDismiss: () => { state.modal = null; draw(); },
    items: [
      {
        id: 'lm-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title,
        color: PALETTE.muted,
        ...(dividers.length ? { dividers } : {}),
      },
      ...(picker ? [{ ...picker, id: 'lm-node', label: 'нода лимитов', x: pickerX, y: 0, bg: PALETTE.background }] : []),
      lmRefBtn,
      { id: 'lm-hdr-dot', type: 'text', x: Math.max(5, w - 8), y: 0, width: 3, text: ' · ', color: PALETTE.muted, bg: PALETTE.background },
      modalCloseBtn('lm-close', w),
      {
        id: 'lm-scroll',
        type: 'scroll',
        x: 2,
        y: 2,
        width: scrollW,
        height: topScrollH,
        label: 'лимиты ноды',
        contentRows: Math.max(topScrollH, topSy),
        items: topItems,
      },
      ...chartItems,
      ...(meScrollY
        ? [
            {
              id: 'lm-me-scroll',
              type: 'scroll',
              x: 2,
              y: meScrollY,
              width: scrollW,
              height: meScrollH,
              label: 'личная статистика',
              contentRows: Math.max(meScrollH, meSy),
              items: meItems,
            },
          ]
        : []),
    ],
  };
}
