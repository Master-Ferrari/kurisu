import { fitText, textWidth } from '../framemono/grid.js';
import {
  defaultRoutingConfig,
  engineShortName,
  evaluateRouting,
  formatActionSummary,
  formatConditionSummary,
  normalizeRoutingConfig,
  ROUTING_ENGINES,
  ROUTING_OPS,
  targetDisplayLabel,
} from './routing-engine.js';

export const ROUTING_TAB_ID = '__routing__';

const PCT_PRESETS = [5, 10, 15, 20, 25, 30, 40, 50, 60, 70, 80, 90];
const WEIGHT_PRESETS = [10, 20, 25, 30, 40, 50, 60, 70, 75, 80, 90];
const TEST_PCT_STEPS = [100, 75, 50, 35, 20, 10, 0];

const THEN_LABELS = {
  pick: 'взять',
  order: 'по порядку',
  max_limit: 'макс %',
  percent: 'по весам %',
};

export function createRoutingState() {
  return {
    loaded: false,
    loading: false,
    saving: false,
    error: '',
    savedConfig: null,
    config: defaultRoutingConfig(0),
    snapshot: [],
    dirty: false,
    selectedRuleId: '',
    fixedNodeId: '',
    fixedEngine: '',
    testMode: false,
    overrides: {},
  };
}

function cloneConfig(cfg) {
  return JSON.parse(JSON.stringify(normalizeRoutingConfig(cfg, { fallbackToDefault: false })));
}

function sameConfig(a, b) {
  try {
    const na = normalizeRoutingConfig(a, { fallbackToDefault: false });
    const nb = normalizeRoutingConfig(b, { fallbackToDefault: false });
    return JSON.stringify(na.rules) === JSON.stringify(nb.rules);
  } catch {
    return false;
  }
}

function makeRuleId(rules) {
  const used = new Set((rules || []).map((r) => r.id));
  let idx = (rules?.length || 0) + 1;
  while (used.has(`r_${idx}`)) idx++;
  return `r_${idx}`;
}

function markDirty(rt) {
  rt.dirty = !sameConfig(rt.config, rt.savedConfig);
}

function liveNodesFromSnapshot(snapshot, managed = []) {
  const byId = new Map();
  for (const n of (Array.isArray(managed) ? managed : [])) {
    if (n?.id) byId.set(n.id, { id: n.id, name: n.name || n.id, online: Boolean(n.online), engines: n.engines || [] });
  }
  for (const c of (Array.isArray(snapshot) ? snapshot : [])) {
    if (!c?.nodeId) continue;
    const prev = byId.get(c.nodeId) || { id: c.nodeId, name: c.nodeName || c.nodeId, online: Boolean(c.online), engines: [] };
    if (!prev.engines.includes(c.engine)) prev.engines = [...prev.engines, c.engine];
    byId.set(c.nodeId, prev);
  }
  return [...byId.values()];
}

function pctColor(pct, PALETTE) {
  if (pct === null || pct === undefined) return PALETTE.muted;
  if (pct <= 0) return PALETTE.negative || PALETTE.amber;
  if (pct < 30) return PALETTE.amber;
  return PALETTE.positive;
}

function formatRulePct(tr) {
  if (!tr || tr.pct === null || tr.pct === undefined) return '';
  return `${Math.round(tr.pct)}%`;
}

function formatCandidateTag(candidate, nodes, multiNode) {
  if (!candidate) return '';
  const eng = engineShortName(candidate.engine, false);
  if (!multiNode) return eng;
  const node = nodes.find((n) => n.id === candidate.nodeId);
  return `${eng} · ${node?.name || candidate.nodeId}`;
}

export function buildRoutingTabItems({
  items,
  state,
  PALETTE,
  boxTopY,
  boxBottomY,
  cols,
  draw,
  onSave,
  onRefresh,
  action,
  caption,
  rightActions,
}) {
  const rt = state.routing;
  const nodes = liveNodesFromSnapshot(rt.snapshot, state.managed);
  const multiNode = nodes.length > 1;
  const overrides = rt.testMode ? rt.overrides : null;
  const evaluation = evaluateRouting(rt.config, rt.snapshot, {
    fixedNodeId: rt.fixedNodeId,
    fixedEngine: rt.fixedEngine,
    overrides,
    // Deterministic midpoint in live preview for weighted split rules
    random: () => 0.35,
  });

  const traceById = new Map(evaluation.trace.map((t) => [t.ruleId, t]));
  const narrow = cols < 66;
  const div1 = narrow ? 3 : 2;
  const div2 = div1 + 2;
  const dividers = [div1, div2];

  items.push({
    id: 'box-main',
    type: 'box',
    x: 0,
    y: boxTopY,
    width: cols,
    height: Math.max(6, boxBottomY - boxTopY + 1),
    color: PALETTE.muted,
    dividers,
  });

  // --- Row 1: Toolbar (result + client auto filters on left, actions on right) ---
  const addStep = () => {
    const rules = rt.config.rules;
    const id = makeRuleId(rules);
    const newRule = {
      id,
      enabled: true,
      when: { kind: 'limit', negate: false, target: 'claude', nodeId: '', op: '<', percent: 30 },
      then: { kind: 'pick', targets: [{ engine: 'codex', nodeId: '', weight: 100 }] },
    };
    const lastIdx = rules.length - 1;
    const insertAt = lastIdx >= 0 && rules[lastIdx]?.when?.kind === 'always' ? lastIdx : rules.length;
    rules.splice(insertAt, 0, newRule);
    rt.selectedRuleId = id;
    markDirty(rt);
    draw();
  };

  const resetDraft = () => {
    if (rt.savedConfig) {
      rt.config = cloneConfig(rt.savedConfig);
    } else {
      rt.config = defaultRoutingConfig(0);
    }
    rt.selectedRuleId = '';
    rt.dirty = false;
    rt.error = '';
    draw();
  };

  const rightBtns = [
    action('rt-add', 0, 0, narrow ? '[+]' : '[+ шаг]', addStep, {
      disabled: rt.saving || rt.config.rules.length >= 32,
      label: 'добавить шаг роутинга',
    }),
    action('rt-test', 0, 0, rt.testMode ? '[● тест]' : '[тест]', () => {
      rt.testMode = !rt.testMode;
      draw();
    }, {
      color: rt.testMode ? PALETTE.positive : PALETTE.muted,
      label: 'режим проверки с ручными лимитами',
    }),
    ...(rt.dirty
      ? [action('rt-reset', 0, 0, '[отмена]', resetDraft, { disabled: rt.saving, label: 'отменить изменения' })]
      : []),
    action('rt-save', 0, 0, rt.saving ? '[сохранение…]' : '[сохранить]', onSave, {
      disabled: rt.saving || !rt.dirty,
      color: rt.dirty ? PALETTE.positive : PALETTE.muted,
      label: 'сохранить схему роутинга',
    }),
  ];
  const actionsLeftX = rightActions(items, cols - 2, boxTopY + (narrow ? 2 : 1), rightBtns);

  const selectedLabel = evaluation.selected
    ? formatCandidateTag(evaluation.selected, nodes, multiNode) + (evaluation.fallback ? ' · фолбэк' : '')
    : 'нет доступных';
  const resultColor = evaluation.selected
    ? (evaluation.fallback ? PALETTE.amber : PALETTE.positive)
    : (PALETTE.negative || PALETTE.amber);

  // Client filter menus (simulate node=auto/specific + engine=auto/specific)
  const nodeFilterLbl = rt.fixedNodeId
    ? (nodes.find((n) => n.id === rt.fixedNodeId)?.name || rt.fixedNodeId)
    : 'авто';
  const engFilterLbl = rt.fixedEngine ? engineShortName(rt.fixedEngine, true) : 'авто';
  const nodeMenuText = `[нода:${fitText(nodeFilterLbl, 10, true)}]`;
  const engMenuText = `[движок:${engFilterLbl}]`;
  const resText = `итог: ${selectedLabel}`;
  const row1Max = Math.max(12, (narrow ? cols - 2 : actionsLeftX - 2) - 2);
  let rx = 2;
  const resW = Math.min(textWidth(resText), row1Max);
  items.push({
    id: 'rt-result',
    type: 'rich',
    x: rx,
    y: boxTopY + 1,
    width: resW,
    runs: [
      { text: 'итог: ', color: PALETTE.muted },
      { text: fitText(selectedLabel, Math.max(4, resW - 6), true), color: resultColor },
    ],
  });
  rx += resW + 2;

  if (!narrow && rx + textWidth(nodeMenuText) + 1 + textWidth(engMenuText) <= actionsLeftX - 2) {
    items.push(
      {
        id: 'rt-filter-node',
        type: 'menu',
        compact: true,
        x: rx,
        y: boxTopY + 1,
        width: textWidth(nodeMenuText),
        text: nodeMenuText,
        color: rt.fixedNodeId ? PALETTE.positive : PALETTE.muted,
        label: 'симуляция выбора ноды',
        options: [
          {
            text: (!rt.fixedNodeId ? '● ' : '  ') + 'авто',
            onActivate: () => { rt.fixedNodeId = ''; draw(); },
          },
          ...nodes.map((n) => ({
            text: (rt.fixedNodeId === n.id ? '● ' : '  ') + (n.name || n.id) + (n.online ? '' : ' · офлайн'),
            onActivate: () => { rt.fixedNodeId = n.id; draw(); },
          })),
        ],
      },
      {
        id: 'rt-filter-eng',
        type: 'menu',
        compact: true,
        x: rx + textWidth(nodeMenuText) + 1,
        y: boxTopY + 1,
        width: textWidth(engMenuText),
        text: engMenuText,
        color: rt.fixedEngine ? PALETTE.positive : PALETTE.muted,
        label: 'симуляция выбора движка',
        options: [
          {
            text: (!rt.fixedEngine ? '● ' : '  ') + 'авто',
            onActivate: () => { rt.fixedEngine = ''; draw(); },
          },
          ...ROUTING_ENGINES.map((e) => ({
            text: (rt.fixedEngine === e ? '● ' : '  ') + e,
            onActivate: () => { rt.fixedEngine = e; draw(); },
          })),
        ],
      },
    );
  }

  // --- Row 2: Live limits strip OR interactive test % override strip ---
  const stripY = boxTopY + div1 + 1;
  if (rt.testMode) {
    const clearBtn = action('rt-test-clear', 0, 0, '[живые]', () => {
      rt.overrides = {};
      draw();
    }, {
      disabled: !Object.keys(rt.overrides || {}).length,
      label: 'сбросить тестовые лимиты на живые',
    });
    const stripRight = rightActions(items, cols - 2, stripY, [clearBtn]);
    let tx = 2;
    items.push(caption('rt-test-lbl', tx, stripY, 6, 'тест:', PALETTE.amber));
    tx += 6;
    const snaps = evaluation.effectiveSnapshot;
    if (!snaps.length) {
      items.push(caption('rt-test-empty', tx, stripY, Math.max(8, stripRight - tx - 1), 'нет нод для проверки', PALETTE.dim));
    } else {
      for (const c of snaps) {
        const key = `${c.nodeId}:${c.engine}`;
        const hasOv = Object.prototype.hasOwnProperty.call(rt.overrides || {}, key);
        const pctLabel = !c.online
          ? 'офлайн'
          : c.remainingPercent === null || c.remainingPercent === undefined
            ? '—'
            : `${Math.round(c.remainingPercent)}%`;
        const chipBase = multiNode
          ? `${c.nodeName || c.nodeId}:${engineShortName(c.engine, true)} ${pctLabel}`
          : `${engineShortName(c.engine, true)} ${pctLabel}`;
        const chipText = `[${chipBase}]`;
        const chipW = textWidth(chipText);
        if (tx + chipW > stripRight - 1) break;
        items.push({
          id: `rt-ov-${c.nodeId}-${c.engine}`,
          type: 'menu',
          compact: true,
          x: tx,
          y: stripY,
          width: chipW,
          text: chipText,
          color: hasOv ? PALETTE.positive : PALETTE.muted,
          label: `тестовый лимит ${c.nodeId} ${c.engine}`,
          options: [
            {
              text: (!hasOv ? '● ' : '  ') + 'живое значение',
              onActivate: () => {
                delete rt.overrides[key];
                draw();
              },
            },
            ...TEST_PCT_STEPS.map((val) => ({
              text: (hasOv && c.online && c.remainingPercent === val ? '● ' : '  ') + `${val}%`,
              onActivate: () => {
                rt.overrides = { ...(rt.overrides || {}), [key]: { online: true, remainingPercent: val } };
                draw();
              },
            })),
            {
              text: (hasOv && !c.online ? '● ' : '  ') + 'офлайн',
              onActivate: () => {
                rt.overrides = { ...(rt.overrides || {}), [key]: { online: false, remainingPercent: 0 } };
                draw();
              },
            },
          ],
        });
        tx += chipW + 1;
      }
    }
  } else {
    const refBtn = action('rt-refresh', 0, 0, '[↻]', onRefresh, {
      disabled: rt.loading,
      label: 'обновить живые лимиты',
    });
    const stripRight = rightActions(items, cols - 2, stripY, [refBtn]);
    const availW = Math.max(8, stripRight - 3);
    if (rt.error) {
      items.push(caption('rt-err', 2, stripY, availW, fitText(rt.error, availW, true), PALETTE.amber));
    } else if (rt.loading && !rt.loaded) {
      items.push(caption('rt-load', 2, stripY, availW, 'загрузка схемы и лимитов…', PALETTE.muted));
    } else if (!evaluation.effectiveSnapshot.length) {
      items.push(caption('rt-nosnap', 2, stripY, availW, 'нет подключённых нод с движками', PALETTE.muted));
    } else {
      const byNode = new Map();
      for (const c of evaluation.effectiveSnapshot) {
        if (!byNode.has(c.nodeId)) {
          byNode.set(c.nodeId, { name: c.nodeName || c.nodeId, online: c.online, items: [] });
        }
        byNode.get(c.nodeId).items.push(c);
      }
      const runs = [];
      let firstNode = true;
      for (const [, info] of byNode) {
        if (!firstNode) runs.push({ text: '  │  ', color: PALETTE.line });
        firstNode = false;
        runs.push({ text: `${info.name}: `, color: info.online ? PALETTE.muted : PALETTE.dim });
        if (!info.online) {
          runs.push({ text: 'не в сети', color: PALETTE.dim });
          continue;
        }
        info.items.forEach((c, idx) => {
          if (idx > 0) runs.push({ text: ' · ', color: PALETTE.dim });
          const pctStr = c.remainingPercent === null || c.remainingPercent === undefined
            ? '—'
            : `${Math.round(c.remainingPercent)}%`;
          runs.push({ text: `${engineShortName(c.engine, narrow)} `, color: PALETTE.foreground });
          runs.push({ text: pctStr, color: pctColor(c.remainingPercent, PALETTE) });
        });
      }
      items.push({ id: 'rt-live-strip', type: 'rich', x: 2, y: stripY, width: availW, runs });
    }
  }

  // --- Main scrollable 1Б scheme ---
  const scrollY = boxTopY + div2 + 1;
  const scrollH = Math.max(3, boxBottomY - scrollY);
  const scrollW = Math.max(20, cols - 2);
  const cardW = Math.max(30, Math.min(scrollW - 2, 74));
  const cardX = Math.max(1, Math.floor((scrollW - 1 - cardW) / 2));
  const splitRel = Math.max(13, Math.min(cardW - 15, Math.round(cardW * 0.44)));
  const leftInnerW = Math.max(6, splitRel - 3);
  const rightInnerW = Math.max(6, cardW - splitRel - 4);

  const canvasItems = [];
  let cy = 0;

  const rules = rt.config.rules;
  if (!rules.length) {
    canvasItems.push(
      caption('rt-empty-1', cardX, 1, cardW, 'схема пуста — нажми (+ шаг), чтобы добавить правило', PALETTE.muted),
    );
    cy = 3;
  } else {
    rules.forEach((rule, idx) => {
      const tr = traceById.get(rule.id);
      const isLast = idx === rules.length - 1;
      const isSelected = rt.selectedRuleId === rule.id;
      const isMatched = tr?.status === 'matched';
      const isNoTarget = tr?.status === 'no_target';
      const isSkipped = tr?.status === 'skipped';
      const isDisabled = !rule.enabled || tr?.status === 'disabled';

      // Border and text color encode live routing state right inside the scheme (no separate inspector!)
      const borderColor = isSelected
        ? PALETTE.foreground
        : isMatched
          ? PALETTE.positive
          : isNoTarget
            ? PALETTE.amber
            : isSkipped || isDisabled
              ? PALETTE.line
              : PALETTE.muted;

      const condTextColor = isDisabled || isSkipped
        ? PALETTE.dim
        : isMatched
          ? PALETTE.positive
          : PALETTE.foreground;

      const actTextColor = isDisabled || isSkipped
        ? PALETTE.dim
        : isMatched
          ? PALETTE.positive
          : PALETTE.muted;

      const condSummary = formatConditionSummary(rule.when, { nodes, isFirst: idx === 0, short: leftInnerW < 18 });
      const actSummary = formatActionSummary(rule.then, { nodes, short: rightInnerW < 20 });
      const livePct = rule.when.kind !== 'always' ? formatRulePct(tr) : '';
      const marker = isDisabled ? '○ ' : isMatched ? '★ ' : '▸ ';

      const topLine = '╭' + '─'.repeat(splitRel - 1) + '┬' + '─'.repeat(cardW - splitRel - 2) + '╮';
      const botJoin = isLast ? '┴' : '┼';
      const botLine = '╰' + '─'.repeat(splitRel - 1) + botJoin + '─'.repeat(cardW - splitRel - 2) + '╯';
      const midDivLine = '├' + '─'.repeat(splitRel - 1) + '┼' + '─'.repeat(cardW - splitRel - 2) + '┤';

      const cardH = isSelected ? 6 : 3;

      // Top border
      canvasItems.push({
        id: `rt-c-${rule.id}-top`,
        type: 'text',
        x: cardX,
        y: cy,
        width: cardW,
        text: topLine,
        color: borderColor,
      });

      // Summary row (y + 1)
      const sumY = cy + 1;
      canvasItems.push(
        { id: `rt-c-${rule.id}-bl`, type: 'text', x: cardX, y: sumY, width: 1, text: '│', color: borderColor },
        { id: `rt-c-${rule.id}-bm`, type: 'text', x: cardX + splitRel, y: sumY, width: 1, text: '│', color: borderColor },
        { id: `rt-c-${rule.id}-br`, type: 'text', x: cardX + cardW - 1, y: sumY, width: 1, text: '│', color: borderColor },
      );

      const pctW = livePct ? textWidth(livePct) + 1 : 0;
      const condAvail = Math.max(4, leftInnerW - pctW);
      const condBtnText = fitText(condSummary, condAvail, true);
      canvasItems.push({
        id: `rt-c-${rule.id}-cond`,
        type: 'button',
        x: cardX + 2,
        y: sumY,
        width: condAvail,
        fullHitWidth: true,
        text: condBtnText,
        color: condTextColor,
        label: `шаг ${idx + 1}: ${condSummary}`,
        onActivate: () => {
          rt.selectedRuleId = isSelected ? '' : rule.id;
          draw();
        },
      });
      if (livePct) {
        const pctTone = isDisabled || isSkipped
          ? PALETTE.dim
          : isMatched
            ? PALETTE.positive
            : pctColor(tr?.pct, PALETTE);
        canvasItems.push(
          caption(`rt-c-${rule.id}-pct`, cardX + splitRel - 1 - textWidth(livePct), sumY, textWidth(livePct), livePct, pctTone),
        );
      }

      const rightText = fitText(
        marker + actSummary + (isNoTarget && rightInnerW >= 24 ? ' · нет' : ''),
        rightInnerW,
        true,
      );
      canvasItems.push({
        id: `rt-c-${rule.id}-act`,
        type: 'button',
        x: cardX + splitRel + 2,
        y: sumY,
        width: rightInnerW,
        fullHitWidth: true,
        text: rightText,
        color: actTextColor,
        label: `действие шага ${idx + 1}: ${actSummary}`,
        onActivate: () => {
          rt.selectedRuleId = isSelected ? '' : rule.id;
          draw();
        },
      });

      // Expanded inline edit rows inside the card (when selected)
      if (isSelected) {
        const divY = cy + 2;
        const rowA = cy + 3;
        const rowB = cy + 4;
        canvasItems.push(
          { id: `rt-c-${rule.id}-div`, type: 'text', x: cardX, y: divY, width: cardW, text: midDivLine, color: borderColor },
          { id: `rt-c-${rule.id}-l1`, type: 'text', x: cardX, y: rowA, width: 1, text: '│', color: borderColor },
          { id: `rt-c-${rule.id}-m1`, type: 'text', x: cardX + splitRel, y: rowA, width: 1, text: '│', color: borderColor },
          { id: `rt-c-${rule.id}-r1`, type: 'text', x: cardX + cardW - 1, y: rowA, width: 1, text: '│', color: borderColor },
          { id: `rt-c-${rule.id}-l2`, type: 'text', x: cardX, y: rowB, width: 1, text: '│', color: borderColor },
          { id: `rt-c-${rule.id}-m2`, type: 'text', x: cardX + splitRel, y: rowB, width: 1, text: '│', color: borderColor },
          { id: `rt-c-${rule.id}-r2`, type: 'text', x: cardX + cardW - 1, y: rowB, width: 1, text: '│', color: borderColor },
        );

        // Left edit row A: (если / если не / всегда) + (target engine)
        let lx = cardX + 2;
        const leftMaxX = cardX + splitRel - 1;
        const kindLabel = rule.when.kind === 'always'
          ? '[всегда]'
          : rule.when.negate
            ? '[если не]'
            : '[если]';
        canvasItems.push({
          id: `rt-e-${rule.id}-wkind`,
          type: 'menu',
          compact: true,
          x: lx,
          y: rowA,
          width: textWidth(kindLabel),
          text: kindLabel,
          color: PALETTE.muted,
          label: 'тип условия',
          options: [
            {
              text: (rule.when.kind !== 'always' && !rule.when.negate ? '● ' : '  ') + 'если',
              onActivate: () => {
                if (rule.when.kind === 'always') rule.when.kind = 'available';
                rule.when.negate = false;
                markDirty(rt);
                draw();
              },
            },
            {
              text: (rule.when.kind !== 'always' && rule.when.negate ? '● ' : '  ') + 'если не',
              onActivate: () => {
                if (rule.when.kind === 'always') rule.when.kind = 'available';
                rule.when.negate = true;
                markDirty(rt);
                draw();
              },
            },
            {
              text: (rule.when.kind === 'always' ? '● ' : '  ') + 'всегда',
              onActivate: () => {
                rule.when.kind = 'always';
                rule.when.negate = false;
                markDirty(rt);
                draw();
              },
            },
          ],
        });
        lx += textWidth(kindLabel) + 1;

        if (rule.when.kind !== 'always') {
          const subjLabel = `[${fitText(targetDisplayLabel({ engine: rule.when.target, nodeId: rule.when.nodeId }, nodes, leftInnerW < 22), Math.max(4, leftMaxX - lx - 2), true)}]`;
          const subjectOptions = [
            ...ROUTING_ENGINES.map((eng) => ({
              text: (!rule.when.nodeId && rule.when.target === eng ? '● ' : '  ') + eng + (multiNode ? ' · любая' : ''),
              onActivate: () => {
                rule.when.target = eng;
                rule.when.nodeId = '';
                markDirty(rt);
                draw();
              },
            })),
            ...(multiNode
              ? nodes.flatMap((n) =>
                  (n.engines?.length ? n.engines : ROUTING_ENGINES).map((eng) => ({
                    text: (rule.when.nodeId === n.id && rule.when.target === eng ? '● ' : '  ') + `${n.name || n.id}:${eng}`,
                    onActivate: () => {
                      rule.when.target = eng;
                      rule.when.nodeId = n.id;
                      markDirty(rt);
                      draw();
                    },
                  })),
                )
              : []),
          ];
          if (lx + textWidth(subjLabel) <= leftMaxX) {
            canvasItems.push({
              id: `rt-e-${rule.id}-wsubj`,
              type: 'menu',
              compact: true,
              x: lx,
              y: rowA,
              width: textWidth(subjLabel),
              text: subjLabel,
              color: PALETTE.positive,
              label: 'движок проверки',
              options: subjectOptions,
            });
          }

          // Left edit row B: (доступен / лимит < / <= / > / >=) + (30%)
          let bx = cardX + 2;
          const checkText = rule.when.kind === 'available' ? '[доступен]' : `[лимит ${rule.when.op}]`;
          canvasItems.push({
            id: `rt-e-${rule.id}-wop`,
            type: 'menu',
            compact: true,
            x: bx,
            y: rowB,
            width: textWidth(checkText),
            text: checkText,
            color: PALETTE.muted,
            label: 'оператор проверки',
            options: [
              {
                text: (rule.when.kind === 'available' ? '● ' : '  ') + 'доступен',
                onActivate: () => {
                  rule.when.kind = 'available';
                  markDirty(rt);
                  draw();
                },
              },
              ...ROUTING_OPS.map((op) => ({
                text: (rule.when.kind === 'limit' && rule.when.op === op ? '● ' : '  ') + `лимит ${op} %`,
                onActivate: () => {
                  rule.when.kind = 'limit';
                  rule.when.op = op;
                  markDirty(rt);
                  draw();
                },
              })),
            ],
          });
          bx += textWidth(checkText) + 1;

          if (rule.when.kind === 'limit' && bx + 5 <= leftMaxX) {
            const pctText = `[${rule.when.percent}%]`;
            canvasItems.push({
              id: `rt-e-${rule.id}-wpct`,
              type: 'menu',
              compact: true,
              x: bx,
              y: rowB,
              width: textWidth(pctText),
              text: pctText,
              color: PALETTE.positive,
              label: 'порог процента',
              options: PCT_PRESETS.map((p) => ({
                text: (rule.when.percent === p ? '● ' : '  ') + `${p}%`,
                onActivate: () => {
                  rule.when.percent = p;
                  markDirty(rt);
                  draw();
                },
              })),
            });
          }
        } else {
          canvasItems.push(
            caption(`rt-e-${rule.id}-always-hint`, cardX + 2, rowB, leftInnerW, 'срабатывает без проверки', PALETTE.dim),
          );
        }

        // Right edit row A: (режим: взять / по порядку / макс % / по весам %) + (+)
        let ax = cardX + splitRel + 2;
        const rightMaxX = cardX + cardW - 2;
        const modeText = `[${THEN_LABELS[rule.then.kind] || 'взять'}]`;
        canvasItems.push({
          id: `rt-e-${rule.id}-tkind`,
          type: 'menu',
          compact: true,
          x: ax,
          y: rowA,
          width: textWidth(modeText),
          text: modeText,
          color: PALETTE.muted,
          label: 'режим выбора',
          options: Object.entries(THEN_LABELS).map(([k, lbl]) => ({
            text: (rule.then.kind === k ? '● ' : '  ') + lbl,
            onActivate: () => {
              rule.then.kind = k;
              if (k === 'pick') {
                rule.then.targets = [rule.then.targets[0] || { engine: 'codex', nodeId: '', weight: 100 }];
              } else if (rule.then.targets.length < 2) {
                const firstEng = rule.then.targets[0]?.engine || 'codex';
                const secondEng = ROUTING_ENGINES.find((e) => e !== firstEng) || 'claude';
                rule.then.targets = [
                  { ...(rule.then.targets[0] || { engine: firstEng, nodeId: '' }), weight: 50 },
                  { engine: secondEng, nodeId: '', weight: 50 },
                ];
              }
              markDirty(rt);
              draw();
            },
          })),
        });
        ax += textWidth(modeText) + 1;

        if (rule.then.kind !== 'pick' && rule.then.targets.length < 6 && ax + 3 <= rightMaxX) {
          const unused = ROUTING_ENGINES.find((e) => !rule.then.targets.some((t) => !t.nodeId && t.engine === e)) || 'codex';
          canvasItems.push(action(`rt-e-${rule.id}-tadd`, ax, rowA, '[+]', () => {
            rule.then.targets.push({ engine: unused, nodeId: '', weight: 50 });
            markDirty(rt);
            draw();
          }, { label: 'добавить вариант цели' }));
        }

        // Right edit row B: target chips
        let tx = cardX + splitRel + 2;
        rule.then.targets.forEach((entry, tIdx) => {
          const baseLbl = targetDisplayLabel(entry, nodes, true);
          const chipLbl = rule.then.kind === 'percent' ? `[${baseLbl} ${entry.weight}%]` : `[${baseLbl}]`;
          const chipW = textWidth(chipLbl);
          if (tx + chipW > rightMaxX) return;
          const opts = [
            ...ROUTING_ENGINES.map((eng) => ({
              text: (!entry.nodeId && entry.engine === eng ? '● ' : '  ') + eng + (multiNode ? ' · любая' : ''),
              onActivate: () => {
                entry.engine = eng;
                entry.nodeId = '';
                markDirty(rt);
                draw();
              },
            })),
            ...(multiNode
              ? nodes.flatMap((n) =>
                  (n.engines?.length ? n.engines : ROUTING_ENGINES).map((eng) => ({
                    text: (entry.nodeId === n.id && entry.engine === eng ? '● ' : '  ') + `${n.name || n.id}:${eng}`,
                    onActivate: () => {
                      entry.engine = eng;
                      entry.nodeId = n.id;
                      markDirty(rt);
                      draw();
                    },
                  })),
                )
              : []),
            ...(rule.then.kind === 'percent'
              ? WEIGHT_PRESETS.map((wVal) => ({
                  text: (entry.weight === wVal ? '● ' : '  ') + `вес ${wVal}%`,
                  onActivate: () => {
                    entry.weight = wVal;
                    markDirty(rt);
                    draw();
                  },
                }))
              : []),
            ...(rule.then.targets.length > 1
              ? [{
                  text: '  убрать',
                  onActivate: () => {
                    rule.then.targets.splice(tIdx, 1);
                    markDirty(rt);
                    draw();
                  },
                }]
              : []),
          ];
          canvasItems.push({
            id: `rt-e-${rule.id}-t-${tIdx}`,
            type: 'menu',
            compact: true,
            x: tx,
            y: rowB,
            width: chipW,
            text: chipLbl,
            color: PALETTE.positive,
            label: `цель ${tIdx + 1}`,
            options: opts,
          });
          tx += chipW + 1;
        });
      }

      // Bottom border (with flush controls on selected card!)
      const botY = cy + cardH - 1;
      canvasItems.push({
        id: `rt-c-${rule.id}-bot`,
        type: 'text',
        x: cardX,
        y: botY,
        width: cardW,
        text: botLine,
        color: borderColor,
      });

      if (isSelected) {
        let bx = cardX + 2;
        const moveRule = (delta) => {
          const target = idx + delta;
          if (target < 0 || target >= rules.length) return;
          const [moved] = rules.splice(idx, 1);
          rules.splice(target, 0, moved);
          markDirty(rt);
          draw();
        };
        if (idx > 0 && bx + 3 < cardX + splitRel) {
          canvasItems.push(action(`rt-e-${rule.id}-up`, bx, botY, '[↑]', () => moveRule(-1), {
            bg: PALETTE.background,
            label: 'поднять шаг выше',
          }));
          bx += 3;
        }
        if (idx < rules.length - 1 && bx + 3 < cardX + splitRel) {
          canvasItems.push(action(`rt-e-${rule.id}-dn`, bx, botY, '[↓]', () => moveRule(1), {
            bg: PALETTE.background,
            label: 'опустить шаг ниже',
          }));
          bx += 3;
        }
        const togText = rule.enabled ? '[вкл]' : '[выкл]';
        if (bx + 1 + textWidth(togText) < cardX + splitRel) {
          canvasItems.push(action(`rt-e-${rule.id}-en`, bx + 1, botY, togText, () => {
            rule.enabled = !rule.enabled;
            markDirty(rt);
            draw();
          }, {
            bg: PALETTE.background,
            color: rule.enabled ? PALETTE.positive : PALETTE.muted,
            label: rule.enabled ? 'выключить шаг' : 'включить шаг',
          }));
        }

        const delText = '[×]';
        const doneText = '[готово]';
        const delX = cardX + cardW - 2 - textWidth(delText);
        const doneX = delX - 1 - textWidth(doneText);
        if (doneX > cardX + splitRel) {
          canvasItems.push(action(`rt-e-${rule.id}-done`, doneX, botY, doneText, () => {
            rt.selectedRuleId = '';
            draw();
          }, {
            bg: PALETTE.background,
            color: PALETTE.positive,
            label: 'свернуть редактирование шага',
          }));
        }
        if (delX > cardX + splitRel) {
          canvasItems.push(action(`rt-e-${rule.id}-del`, delX, botY, delText, () => {
            rules.splice(idx, 1);
            rt.selectedRuleId = '';
            markDirty(rt);
            draw();
          }, {
            bg: PALETTE.background,
            label: 'удалить шаг',
          }));
        }
      }

      cy += cardH;

      // Flush single-row transition: "иначе" on left, seamless stem-arrow ▼ at split column!
      if (!isLast) {
        const passedHere = tr && (tr.status === 'miss' || tr.status === 'no_target' || tr.status === 'disabled');
        const arrowColor = passedHere
          ? (tr.status === 'no_target' ? PALETTE.amber : PALETTE.foreground)
          : PALETTE.line;
        const elseColor = passedHere ? PALETTE.muted : PALETTE.dim;
        canvasItems.push(
          caption(`rt-tr-${rule.id}-lbl`, cardX + 1, cy, Math.max(5, splitRel - 2), 'иначе', elseColor),
          {
            id: `rt-tr-${rule.id}-arr`,
            type: 'text',
            x: cardX + splitRel,
            y: cy,
            width: 1,
            text: '▼',
            color: arrowColor,
          },
        );
        cy += 1;
      }
    });

    // Subtle fallback footer below the last card
    const fbText = evaluation.fallback && evaluation.selected
      ? `иначе · фолбэк: ${formatCandidateTag(evaluation.selected, nodes, multiNode)}`
      : 'иначе · фолбэк: лучший доступный';
    canvasItems.push(
      caption(
        'rt-fallback-hint',
        cardX + 1,
        cy + 1,
        cardW - 2,
        fitText(fbText, cardW - 2, true),
        evaluation.fallback ? PALETTE.amber : PALETTE.dim,
      ),
    );
    cy += 3;
  }

  items.push({
    id: 'scroll-routing',
    type: 'scroll',
    x: 1,
    y: scrollY,
    width: scrollW,
    height: scrollH,
    contentRows: Math.max(1, cy),
    label: 'схема роутинга',
    items: canvasItems,
  });
}
