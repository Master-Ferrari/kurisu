import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { PLUGIN_PERMISSIONS } from './plugin-manifest.js?v=media1';
import { pluginThumbnail } from './plugin-thumbnails.js?v=manifest1';

function layoutFooterButtons(width, cancelTxt, okTxt) {
  const okW = textWidth(okTxt);
  const cancelW = textWidth(cancelTxt);
  let okX = Math.max(2, width - okW - 2);
  let dotX = okX - 3;
  let cancelX = dotX - cancelW;
  let dotTxt = ' · ';
  let dotW = 3;
  if (cancelX < 2) {
    cancelX = 2;
    if (cancelX + cancelW + 3 + okW <= width - 1) {
      dotX = cancelX + cancelW;
      okX = dotX + 3;
    } else {
      dotTxt = '·';
      dotW = 1;
      dotX = cancelX + cancelW;
      okX = Math.max(dotX + 1, width - okW - 1);
    }
  }
  return { cancelX, dotX, dotTxt, dotW, okX };
}

export function requestPluginInstall(state, draw, spec) {
  return new Promise(resolve => {
    const modal = { kind: 'plugin-install', ...spec, finish };
    let settled = false;
    function finish(accepted = false) {
      if (settled) return;
      settled = true;
      const current = state.modal === modal;
      if (current) {
        state.modal = null;
        draw();
      }
      resolve(accepted === true);
    }
    if (state.modal && state.modal !== modal) {
      // Do not clobber an active unrelated modal.
      resolve(false);
      return;
    }
    state.modal = modal;
    draw();
  });
}

function sectionHeading(title, width) {
  const prefix = '─ ' + title + ' ';
  const fill = Math.max(1, width - textWidth(prefix));
  return prefix + '─'.repeat(fill);
}

function formatPlanSummary(plan) {
  let installCount = 0;
  let updateCount = 0;
  let enableCount = 0;
  for (const step of plan) {
    if (step?.action === 'enable') enableCount++;
    else if (step?.action === 'update') updateCount++;
    else installCount++;
  }
  const parts = [];
  if (installCount) parts.push(`установить: ${installCount}`);
  if (updateCount) parts.push(`обновить: ${updateCount}`);
  if (enableCount) parts.push(`включить: ${enableCount}`);
  return parts.length > 1
    ? parts.join(' · ')
    : `плагинов в цепочке: ${plan.length}`;
}

function planActionLabel(action) {
  if (action === 'enable') return 'включить';
  if (action === 'update') return 'обновить';
  return 'установить';
}

export function pluginInstallOverlay(state, modal) {
  const {
    id = '',
    name = id,
    authorName = '',
    icon = '',
    mode = 'install',
    manifest = {},
    requirements = { ok: true, checks: [], reasons: [] },
    addedPermissions = [],
    nativeBinary = null,
    nativeMissing = false,
    finish,
  } = modal;

  const plan = Array.isArray(modal.plan) ? modal.plan : [];
  const hasDependencies = Boolean(
    modal.hasDependencies ||
      plan.length > 1 ||
      (Array.isArray(modal.missingDependencies) && modal.missingDependencies.length > 0) ||
      (Array.isArray(modal.dependencyCycles) && modal.dependencyCycles.length > 0)
  );
  const showMultiPlan = plan.length > 1;
  const anyNativeMissing = showMultiPlan
    ? plan.some(p => Boolean(p?.nativeMissing))
    : Boolean(nativeMissing);

  const width = Math.max(30, Math.min(state.cols - 2, 72));
  const innerW = Math.max(16, width - 6);
  const scrollItems = [];
  let y = 0;

  const pushWrapped = (key, text, color, x = 2, w = innerW, extra = null) => {
    const lines = wrapWords(text, Math.max(8, w));
    lines.forEach((line, i) => {
      scrollItems.push({
        id: `inst-${key}-${y}-${i}`,
        type: 'text',
        x,
        y: y++,
        width: Math.max(8, w),
        text: line,
        color,
        ...(extra || {}),
      });
    });
  };

  const renderPermissionsList = (
    itemManifest,
    {
      keyPrefix = 'perm',
      itemMode = mode,
      itemAdded = addedPermissions,
      itemNativeBinary = nativeBinary,
      x = 2,
      w = innerW,
    } = {}
  ) => {
    if (itemManifest?.legacy) {
      pushWrapped(
        `${keyPrefix}-legacy`,
        'старый формат без явного манифеста · права определены по коду',
        PALETTE.muted,
        x,
        w
      );
    }
    const permissions = Array.isArray(itemManifest?.permissions) ? itemManifest.permissions : [];
    const addedSet = new Set(Array.isArray(itemAdded) ? itemAdded : []);
    if (!permissions.length) {
      pushWrapped(`${keyPrefix}-none`, 'без дополнительных разрешений', PALETTE.muted, x, w);
      return;
    }
    for (let i = 0; i < permissions.length; i++) {
      const pid = permissions[i];
      const info = PLUGIN_PERMISSIONS[pid] || { label: pid, level: 'normal' };
      const prefix = info.level === 'danger' ? '! ' : info.level === 'warn' ? '! ' : '· ';
      const suffix = itemMode === 'update' && addedSet.has(pid) ? ' · новое' : '';
      const color = info.level === 'danger'
        ? PALETTE.negative
        : info.level === 'warn'
          ? (PALETTE.amber || PALETTE.foreground)
          : PALETTE.foreground;
      pushWrapped(`${keyPrefix}-${i}`, prefix + info.label + suffix, color, x, w);
      if (pid === 'native' && itemNativeBinary?.sha256) {
        const shortHash = itemNativeBinary.sha256.slice(0, 16) + '…';
        pushWrapped(
          `${keyPrefix}-native-hash`,
          `  сборка ${itemNativeBinary.target || ''} · sha256 ${shortHash}`,
          PALETTE.muted,
          x,
          w
        );
      }
    }
  };

  const summaryText = showMultiPlan
    ? formatPlanSummary(plan)
    : manifest.isolated
      ? 'режим: песочница'
      : 'режим: полный доступ к интерфейсу';
  const summaryColor = showMultiPlan
    ? PALETTE.foreground
    : manifest.isolated
      ? PALETTE.muted
      : PALETTE.negative;

  const showIcon = innerW >= 34;
  if (showIcon) {
    const iconW = 10;
    const iconH = 3;
    const tx = 2 + iconW + 2;
    const tw = Math.max(10, innerW - iconW - 2);
    scrollItems.push({
      id: 'inst-icon',
      type: 'image',
      x: 2,
      y: 0,
      width: iconW,
      height: iconH,
      src: pluginThumbnail(id, icon || manifest.icon),
      fit: 'cover',
      label: name,
    });
    scrollItems.push({
      id: 'inst-name',
      type: 'text',
      x: tx,
      y: 0,
      width: tw,
      text: fitText(name, tw, true),
      color: PALETTE.foreground,
      bold: true,
    });
    const metaText = authorName ? `${id} · ${authorName}` : id;
    scrollItems.push({
      id: 'inst-meta',
      type: 'text',
      x: tx,
      y: 1,
      width: tw,
      text: fitText(metaText, tw, true),
      color: PALETTE.muted,
    });
    scrollItems.push({
      id: 'inst-mode',
      type: 'text',
      x: tx,
      y: 2,
      width: tw,
      text: fitText(summaryText, tw, true),
      color: summaryColor,
    });
    y = iconH + 1;
  } else {
    pushWrapped('name', name, PALETTE.foreground, 2, innerW, { bold: true });
    pushWrapped('meta', authorName ? `${id} · ${authorName}` : id, PALETTE.muted);
    pushWrapped('mode', summaryText, summaryColor);
    y++;
  }

  const rawChecks = Array.isArray(requirements?.checks) ? [...requirements.checks] : [];
  if (!showMultiPlan && manifest.requiresNative && nativeMissing && !rawChecks.some(c => c.kind === 'native-binary')) {
    rawChecks.push({
      kind: 'native-binary',
      ok: false,
      label: 'нет сборки нативной программы для этого компьютера',
    });
  }
  const reqChecks = showMultiPlan
    ? rawChecks.filter(ch => !(ch.kind === 'requires' && ch.ok && /будет (?:установлен|включён)/.test(ch.label || '')))
    : rawChecks;

  if (reqChecks.length) {
    scrollItems.push({
      id: 'inst-req-hdr',
      type: 'text',
      x: 2,
      y: y++,
      width: innerW,
      text: fitText(sectionHeading('требования', innerW), innerW, false),
      color: PALETTE.muted,
    });
    for (let i = 0; i < reqChecks.length; i++) {
      const ch = reqChecks[i];
      pushWrapped(
        'req-' + i,
        (ch.ok ? '✓ ' : '✗ ') + ch.label,
        ch.ok ? PALETTE.foreground : PALETTE.negative
      );
    }
    y++;
  }

  if (showMultiPlan) {
    scrollItems.push({
      id: 'inst-perm-hdr',
      type: 'text',
      x: 2,
      y: y++,
      width: innerW,
      text: fitText(sectionHeading(`плагины и разрешения · ${plan.length}`, innerW), innerW, false),
      color: PALETTE.muted,
    });
    const indentX = innerW >= 24 ? 4 : 2;
    const indentW = Math.max(8, innerW - (indentX - 2));
    for (let idx = 0; idx < plan.length; idx++) {
      const step = plan[idx] || {};
      const stepManifest = step.manifest || {};
      const stepId = step.id || '';
      const stepName = step.name || stepId;
      const actionTxt = planActionLabel(step.action);
      const roleSuffix = step.isTarget ? '' : ' · зависимость';
      const stepHeader = `${idx + 1}. ${stepName} · ${stepId} · ${actionTxt}${roleSuffix}`;
      pushWrapped(`plan-${idx}-hdr`, stepHeader, PALETTE.foreground, 2, innerW, { bold: true });
      pushWrapped(
        `plan-${idx}-mode`,
        stepManifest.isolated ? 'режим: песочница' : 'режим: полный доступ к интерфейсу',
        stepManifest.isolated ? PALETTE.muted : PALETTE.negative,
        indentX,
        indentW
      );
      if (Array.isArray(stepManifest.requires) && stepManifest.requires.length) {
        pushWrapped(
          `plan-${idx}-deps`,
          `зависит от: ${stepManifest.requires.join(', ')}`,
          PALETTE.muted,
          indentX,
          indentW
        );
      }
      renderPermissionsList(stepManifest, {
        keyPrefix: `plan-${idx}-perm`,
        itemMode: step.action === 'update' ? 'update' : 'install',
        itemAdded: step.addedPermissions || [],
        itemNativeBinary: step.nativeBinary || null,
        x: indentX,
        w: indentW,
      });
      if (idx < plan.length - 1) y++;
    }
  } else {
    scrollItems.push({
      id: 'inst-perm-hdr',
      type: 'text',
      x: 2,
      y: y++,
      width: innerW,
      text: fitText(sectionHeading('разрешения', innerW), innerW, false),
      color: PALETTE.muted,
    });
    renderPermissionsList(manifest, {
      keyPrefix: 'perm',
      itemMode: mode,
      itemAdded: addedPermissions,
      itemNativeBinary: nativeBinary,
      x: 2,
      w: innerW,
    });
  }

  const canConfirm = Boolean(requirements?.ok) && !anyNativeMissing;
  if (!canConfirm) {
    y++;
    pushWrapped('blocked', 'установка недоступна · не выполнены требования', PALETTE.negative);
  }

  const title = hasDependencies
    ? width >= 34
      ? mode === 'update'
        ? 'обновление с зависимостями'
        : 'установка с зависимостями'
      : mode === 'update'
        ? 'обновление'
        : 'установка'
    : mode === 'update'
      ? 'обновление плагина'
      : mode === 'review'
        ? 'разрешения плагина'
        : 'установка плагина';

  let okTxt;
  let cancelTxt = '[отмена]';
  if (hasDependencies) {
    if (width >= 42) {
      okTxt = '[установить с зависимостями]';
    } else if (width >= 36) {
      cancelTxt = '[×]';
      okTxt = '[установить с зависимостями]';
    } else {
      cancelTxt = '[×]';
      okTxt = '[установить]';
    }
  } else {
    okTxt = mode === 'update'
      ? '[обновить]'
      : mode === 'review'
        ? '[подтвердить]'
        : '[установить]';
  }

  const height = Math.max(9, Math.min(state.rows - 2, y + 4));
  const { cancelX, dotX, dotTxt, dotW, okX } = layoutFooterButtons(width, cancelTxt, okTxt);

  return {
    id: 'modal-overlay',
    type: 'overlay',
    width,
    height,
    label: title,
    x: Math.floor((state.cols - width) / 2),
    y: Math.floor((state.rows - height) / 2),
    onDismiss: () => finish(false),
    items: [
      { id: 'inst-box', type: 'box', x: 0, y: 0, width, height, title, color: PALETTE.muted },
      {
        id: 'inst-close',
        type: 'button',
        x: Math.max(2, width - 5),
        y: 0,
        text: '[×]',
        bg: PALETTE.background,
        label: 'закрыть',
        onActivate: () => finish(false),
      },
      {
        id: 'inst-scroll',
        type: 'scroll',
        x: 1,
        y: 2,
        width: width - 1,
        height: Math.max(2, height - 4),
        label: title,
        contentRows: y,
        items: scrollItems,
      },
      {
        id: 'inst-no',
        type: 'button',
        x: cancelX,
        y: height - 1,
        text: cancelTxt,
        bg: PALETTE.background,
        onActivate: () => finish(false),
      },
      {
        id: 'inst-dot',
        type: 'text',
        x: dotX,
        y: height - 1,
        width: dotW,
        text: dotTxt,
        color: PALETTE.muted,
        bg: PALETTE.background,
      },
      {
        id: 'inst-yes',
        type: 'button',
        x: okX,
        y: height - 1,
        text: okTxt,
        intent: canConfirm ? 'success' : undefined,
        color: canConfirm ? undefined : PALETTE.dim,
        disabled: !canConfirm,
        bg: PALETTE.background,
        onActivate: () => {
          if (canConfirm) finish(true);
        },
      },
    ],
  };
}
