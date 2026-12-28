export const ROUTING_ENGINES = Object.freeze(['codex', 'agy', 'claude']);
export const ROUTING_WHEN_KINDS = Object.freeze(['always', 'available', 'limit']);
export const ROUTING_OPS = Object.freeze(['<', '<=', '>', '>=']);
export const ROUTING_THEN_KINDS = Object.freeze(['pick', 'order', 'max_limit', 'percent']);

const MAX_RULES = 32;
const MAX_TARGETS = 12;

function clampPercent(val, fallback = 30) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function clampWeight(val, fallback = 50) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(100, Math.round(n)));
}

export function normalizeEngineId(raw, fallback = 'codex') {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'agy' || s === 'claude' || s === 'codex') return s;
  if (s === 'cld') return 'claude';
  if (s === 'cdx' || s === 'openclaw') return 'codex';
  return fallback;
}

function normalizeNodeId(raw) {
  const s = String(raw || '').trim().slice(0, 60);
  if (!s || s === 'auto' || s === '*' || s === 'any') return '';
  return s;
}

function normalizeTargetEntry(raw, fallbackEngine = 'codex') {
  if (typeof raw === 'string') {
    const parts = raw.split(':');
    if (parts.length === 2) {
      return {
        nodeId: normalizeNodeId(parts[0]),
        engine: normalizeEngineId(parts[1], fallbackEngine),
        weight: 50,
      };
    }
    return {
      nodeId: '',
      engine: normalizeEngineId(raw, fallbackEngine),
      weight: 50,
    };
  }
  const obj = raw && typeof raw === 'object' ? raw : {};
  return {
    nodeId: normalizeNodeId(obj.nodeId),
    engine: normalizeEngineId(obj.engine, fallbackEngine),
    weight: clampWeight(obj.weight, 50),
  };
}

export function defaultRoutingConfig(now = 0) {
  return {
    version: 1,
    updatedAt: Number(now) || 0,
    rules: [
      {
        id: 'r_agy_avail',
        enabled: true,
        when: {
          kind: 'available',
          negate: false,
          target: 'agy',
          nodeId: '',
          op: '<',
          percent: 30,
        },
        then: {
          kind: 'pick',
          targets: [{ engine: 'agy', nodeId: '', weight: 100 }],
        },
      },
      {
        id: 'r_claude_low',
        enabled: true,
        when: {
          kind: 'limit',
          negate: false,
          target: 'claude',
          nodeId: '',
          op: '<',
          percent: 30,
        },
        then: {
          kind: 'order',
          targets: [
            { engine: 'codex', nodeId: '', weight: 50 },
            { engine: 'claude', nodeId: '', weight: 50 },
          ],
        },
      },
      {
        id: 'r_max_limit',
        enabled: true,
        when: {
          kind: 'always',
          negate: false,
          target: 'codex',
          nodeId: '',
          op: '<',
          percent: 30,
        },
        then: {
          kind: 'max_limit',
          targets: [
            { engine: 'codex', nodeId: '', weight: 50 },
            { engine: 'claude', nodeId: '', weight: 50 },
          ],
        },
      },
    ],
  };
}

export function normalizeRule(raw, index = 0) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const idRaw = typeof src.id === 'string' ? src.id.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) : '';
  const id = idRaw || `r_${index + 1}`;
  const enabled = src.enabled !== false;

  const wSrc = src.when && typeof src.when === 'object' ? src.when : {};
  const whenKind = ROUTING_WHEN_KINDS.includes(wSrc.kind) ? wSrc.kind : 'always';
  const when = {
    kind: whenKind,
    negate: whenKind === 'always' ? false : Boolean(wSrc.negate),
    target: normalizeEngineId(wSrc.target, 'agy'),
    nodeId: normalizeNodeId(wSrc.nodeId),
    op: ROUTING_OPS.includes(wSrc.op) ? wSrc.op : '<',
    percent: clampPercent(wSrc.percent, 30),
  };

  const tSrc = src.then && typeof src.then === 'object' ? src.then : {};
  const thenKind = ROUTING_THEN_KINDS.includes(tSrc.kind) ? tSrc.kind : 'pick';
  let rawTargets = Array.isArray(tSrc.targets) ? tSrc.targets : [];
  if (!rawTargets.length && tSrc.engine) {
    rawTargets = [{ engine: tSrc.engine, nodeId: tSrc.nodeId || '', weight: 100 }];
  }
  const normalizedTargets = [];
  const seenKey = new Set();
  for (const item of rawTargets) {
    if (normalizedTargets.length >= MAX_TARGETS) break;
    const entry = normalizeTargetEntry(item);
    const dedupeKey = `${entry.nodeId}:${entry.engine}`;
    if (thenKind !== 'percent' && seenKey.has(dedupeKey)) continue;
    seenKey.add(dedupeKey);
    normalizedTargets.push(entry);
  }
  if (!normalizedTargets.length) {
    normalizedTargets.push({ engine: 'codex', nodeId: '', weight: 50 });
  }
  if (thenKind === 'pick') {
    normalizedTargets.splice(1);
  }

  return {
    id,
    enabled,
    when,
    then: {
      kind: thenKind,
      targets: normalizedTargets,
    },
  };
}

export function normalizeRoutingConfig(raw, { fallbackToDefault = true, now = 0 } = {}) {
  if (!raw || typeof raw !== 'object') {
    return fallbackToDefault ? defaultRoutingConfig(now) : { version: 1, updatedAt: Number(now) || 0, rules: [] };
  }
  const rawRules = Array.isArray(raw.rules) ? raw.rules : null;
  if (!rawRules) {
    return fallbackToDefault ? defaultRoutingConfig(now) : { version: 1, updatedAt: Number(now) || 0, rules: [] };
  }
  const seenIds = new Set();
  const rules = [];
  for (let i = 0; i < rawRules.length && rules.length < MAX_RULES; i++) {
    const rule = normalizeRule(rawRules[i], i);
    let uniqueId = rule.id;
    let suffix = 2;
    while (seenIds.has(uniqueId)) {
      uniqueId = `${rule.id}_${suffix++}`;
    }
    seenIds.add(uniqueId);
    rule.id = uniqueId;
    rules.push(rule);
  }
  return {
    version: 1,
    updatedAt: Number(raw.updatedAt || now || 0) || 0,
    rules,
  };
}

export function engineShortName(engine, short = false) {
  if (engine === 'agy') return 'agy';
  if (engine === 'claude') return short ? 'cld' : 'claude';
  return short ? 'cdx' : 'codex';
}

export function targetDisplayLabel(entry, nodes = [], short = false) {
  const eng = engineShortName(entry?.engine || 'codex', short);
  const nid = String(entry?.nodeId || '').trim();
  if (!nid) return eng;
  const node = Array.isArray(nodes) ? nodes.find((n) => n && n.id === nid) : null;
  const nodeLbl = node?.name || nid;
  return `${nodeLbl}:${eng}`;
}

export function formatConditionSummary(when, { nodes = [], isFirst = false, short = false } = {}) {
  const w = when && typeof when === 'object' ? when : { kind: 'always' };
  if (w.kind === 'always') {
    return isFirst ? 'всегда' : 'всегда';
  }
  const subject = targetDisplayLabel({ engine: w.target, nodeId: w.nodeId }, nodes, short);
  if (w.kind === 'available') {
    return w.negate ? `${subject} недоступен` : `${subject} доступен`;
  }
  const op = ROUTING_OPS.includes(w.op) ? w.op : '<';
  const pct = clampPercent(w.percent, 30);
  return w.negate ? `не ${subject} ${op} ${pct}%` : `${subject} ${op} ${pct}%`;
}

export function formatActionSummary(then, { nodes = [], short = false } = {}) {
  const t = then && typeof then === 'object' ? then : { kind: 'pick', targets: [{ engine: 'codex', nodeId: '' }] };
  const list = Array.isArray(t.targets) && t.targets.length ? t.targets : [{ engine: 'codex', nodeId: '', weight: 100 }];
  if (t.kind === 'pick') {
    return targetDisplayLabel(list[0], nodes, short);
  }
  if (t.kind === 'order') {
    return list.map((x) => targetDisplayLabel(x, nodes, short)).join(' → ');
  }
  if (t.kind === 'max_limit') {
    const names = list.map((x) => targetDisplayLabel(x, nodes, short)).join(' · ');
    return `макс %: ${names}`;
  }
  if (t.kind === 'percent') {
    const total = list.reduce((acc, x) => acc + clampWeight(x.weight, 50), 0) || 100;
    return list
      .map((x) => {
        const share = Math.round((clampWeight(x.weight, 50) / total) * 100);
        return `${share}% ${targetDisplayLabel(x, nodes, true)}`;
      })
      .join(' · ');
  }
  return targetDisplayLabel(list[0], nodes, short);
}

function compareOp(val, op, threshold) {
  if (val === null || val === undefined || !Number.isFinite(val)) return false;
  switch (op) {
    case '<': return val < threshold;
    case '<=': return val <= threshold;
    case '>': return val > threshold;
    case '>=': return val >= threshold;
    default: return false;
  }
}

function candidateRemainingScore(c) {
  if (c.remainingPercent === null || c.remainingPercent === undefined || !Number.isFinite(c.remainingPercent)) {
    return 50;
  }
  return Number(c.remainingPercent);
}

function isCandidateAvailable(c) {
  if (!c || !c.online) return false;
  if (c.remainingPercent === null || c.remainingPercent === undefined) return true;
  return Number(c.remainingPercent) > 0;
}

function pickBestCandidate(list) {
  if (!list.length) return null;
  const sorted = list.slice().sort((a, b) => {
    const aKnown = a.remainingPercent !== null && a.remainingPercent !== undefined;
    const bKnown = b.remainingPercent !== null && b.remainingPercent !== undefined;
    const aScore = candidateRemainingScore(a);
    const bScore = candidateRemainingScore(b);
    if (bScore !== aScore) return bScore - aScore;
    if (aKnown !== bKnown) return aKnown ? -1 : 1;
    if (Boolean(b.mine) !== Boolean(a.mine)) return b.mine ? 1 : -1;
    return String(a.nodeId).localeCompare(String(b.nodeId));
  });
  return sorted[0];
}

function applyOverrides(snapshot, overrides) {
  if (!overrides || typeof overrides !== 'object') {
    return snapshot.map((c) => ({ ...c }));
  }
  return snapshot.map((c) => {
    const exact = overrides[`${c.nodeId}:${c.engine}`];
    const byEngine = overrides[c.engine];
    const ov = exact !== undefined ? exact : byEngine;
    if (ov === undefined || ov === null) return { ...c };
    if (typeof ov === 'number') {
      const pct = Math.max(0, Math.min(100, Math.round(ov)));
      return { ...c, online: true, remainingPercent: pct };
    }
    if (typeof ov === 'object') {
      const next = { ...c };
      if (ov.online !== undefined) next.online = Boolean(ov.online);
      if (ov.remainingPercent !== undefined) {
        next.remainingPercent = ov.remainingPercent === null ? null : Math.max(0, Math.min(100, Math.round(Number(ov.remainingPercent))));
      }
      return next;
    }
    return { ...c };
  });
}

function matchingCandidates(pool, entry) {
  const eng = normalizeEngineId(entry?.engine, 'codex');
  const nid = normalizeNodeId(entry?.nodeId);
  return pool.filter((c) => c.engine === eng && (!nid || c.nodeId === nid));
}

function evalCondition(when, condPool) {
  if (when.kind === 'always') {
    return { ok: true, pct: null, reason: 'всегда' };
  }
  const matches = matchingCandidates(condPool, { engine: when.target, nodeId: when.nodeId });
  const available = matches.filter(isCandidateAvailable);
  const onlineKnown = matches.filter((c) => c.online && c.remainingPercent !== null && c.remainingPercent !== undefined);
  const bestPct = onlineKnown.length
    ? Math.max(...onlineKnown.map((c) => Number(c.remainingPercent)))
    : null;

  if (when.kind === 'available') {
    const baseOk = available.length > 0;
    const ok = when.negate ? !baseOk : baseOk;
    const detail = bestPct !== null ? `${Math.round(bestPct)}%` : (matches.some((c) => c.online) ? 'онлайн' : 'офлайн');
    return { ok, pct: bestPct, reason: detail };
  }

  // kind === 'limit'
  const baseOk = bestPct !== null && compareOp(bestPct, when.op, when.percent);
  const ok = when.negate ? !baseOk : baseOk;
  const detail = bestPct !== null ? `${Math.round(bestPct)}%` : 'нет данных';
  return { ok, pct: bestPct, reason: detail };
}

function evalAction(then, actionPool, random) {
  const targets = Array.isArray(then?.targets) ? then.targets : [];
  if (!targets.length || !actionPool.length) return null;

  if (then.kind === 'pick') {
    const matches = matchingCandidates(actionPool, targets[0]);
    return pickBestCandidate(matches);
  }

  if (then.kind === 'order') {
    for (const target of targets) {
      const picked = pickBestCandidate(matchingCandidates(actionPool, target));
      if (picked) return picked;
    }
    return null;
  }

  if (then.kind === 'max_limit') {
    let best = null;
    let bestOrder = Infinity;
    for (let i = 0; i < targets.length; i++) {
      const picked = pickBestCandidate(matchingCandidates(actionPool, targets[i]));
      if (!picked) continue;
      if (!best) {
        best = picked;
        bestOrder = i;
        continue;
      }
      const pScore = candidateRemainingScore(picked);
      const bScore = candidateRemainingScore(best);
      if (pScore > bScore) {
        best = picked;
        bestOrder = i;
      } else if (pScore === bScore) {
        const pKnown = picked.remainingPercent !== null && picked.remainingPercent !== undefined;
        const bKnown = best.remainingPercent !== null && best.remainingPercent !== undefined;
        if (pKnown && !bKnown) {
          best = picked;
          bestOrder = i;
        } else if (pKnown === bKnown && i < bestOrder) {
          best = picked;
          bestOrder = i;
        }
      }
    }
    return best;
  }

  if (then.kind === 'percent') {
    const eligible = [];
    let totalWeight = 0;
    for (const target of targets) {
      const picked = pickBestCandidate(matchingCandidates(actionPool, target));
      if (!picked) continue;
      const w = clampWeight(target.weight, 50);
      eligible.push({ picked, weight: w });
      totalWeight += w;
    }
    if (!eligible.length) return null;
    const roll = Math.max(0, Math.min(0.999999, Number(typeof random === 'function' ? random() : Math.random()) || 0));
    let acc = roll * totalWeight;
    for (const item of eligible) {
      acc -= item.weight;
      if (acc <= 0) return item.picked;
    }
    return eligible[eligible.length - 1].picked;
  }

  return null;
}

/**
 * Evaluate routing rules against a snapshot of accessible (node, engine) candidates.
 *
 * snapshot items: { nodeId, nodeName, online, mine, engine, remainingPercent }
 */
export function evaluateRouting(rawConfig, rawSnapshot = [], opts = {}) {
  const config = normalizeRoutingConfig(rawConfig, { fallbackToDefault: false });
  const fixedNodeId = normalizeNodeId(opts.fixedNodeId);
  const rawFixedEngine = String(opts.fixedEngine || '').trim().toLowerCase();
  const fixedEngine = rawFixedEngine && rawFixedEngine !== 'auto'
    ? normalizeEngineId(rawFixedEngine, '')
    : '';
  const random = typeof opts.random === 'function' ? opts.random : Math.random;

  const baseSnapshot = Array.isArray(rawSnapshot) ? rawSnapshot.filter(Boolean) : [];
  const effectiveSnapshot = applyOverrides(baseSnapshot, opts.overrides);

  // Condition checks see candidates scoped to fixedNodeId (when user pinned a node).
  const condPool = fixedNodeId
    ? effectiveSnapshot.filter((c) => c.nodeId === fixedNodeId)
    : effectiveSnapshot;

  // Action selection only picks AVAILABLE candidates respecting both fixedNodeId and fixedEngine.
  const actionPool = effectiveSnapshot.filter((c) => {
    if (!isCandidateAvailable(c)) return false;
    if (fixedNodeId && c.nodeId !== fixedNodeId) return false;
    if (fixedEngine && c.engine !== fixedEngine) return false;
    return true;
  });

  const trace = [];
  let selected = null;
  let matchedRuleId = null;

  for (const rule of config.rules) {
    if (!rule.enabled) {
      trace.push({
        ruleId: rule.id,
        status: 'disabled',
        conditionOk: false,
        reason: 'выкл',
        pct: null,
        candidate: null,
      });
      continue;
    }
    if (selected) {
      trace.push({
        ruleId: rule.id,
        status: 'skipped',
        conditionOk: false,
        reason: '',
        pct: null,
        candidate: null,
      });
      continue;
    }

    const cond = evalCondition(rule.when, condPool);
    if (!cond.ok) {
      trace.push({
        ruleId: rule.id,
        status: 'miss',
        conditionOk: false,
        reason: cond.reason,
        pct: cond.pct,
        candidate: null,
      });
      continue;
    }

    const picked = evalAction(rule.then, actionPool, random);
    if (!picked) {
      trace.push({
        ruleId: rule.id,
        status: 'no_target',
        conditionOk: true,
        reason: 'нет доступных',
        pct: cond.pct,
        candidate: null,
      });
      continue;
    }

    selected = picked;
    matchedRuleId = rule.id;
    trace.push({
      ruleId: rule.id,
      status: 'matched',
      conditionOk: true,
      reason: cond.reason,
      pct: cond.pct,
      candidate: picked,
    });
  }

  let fallback = false;
  if (!selected) {
    // 1. Any available candidate matching constraints (highest remaining %)
    selected = pickBestCandidate(actionPool);
    // 2. If all candidates are at 0% (exhausted), still pick an online accessible route
    if (!selected) {
      const onlinePool = effectiveSnapshot.filter((c) => {
        if (!c.online) return false;
        if (fixedNodeId && c.nodeId !== fixedNodeId) return false;
        if (fixedEngine && c.engine !== fixedEngine) return false;
        return true;
      });
      selected = pickBestCandidate(onlinePool);
    }
    if (selected) fallback = true;
  }

  return {
    selected,
    fallback,
    matchedRuleId,
    trace,
    effectiveSnapshot,
  };
}
