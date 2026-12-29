import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import {
  COMMON_TIMEZONES,
  EVENT_KINDS,
  WEEKDAY_SHORT_RU,
  computeNextFireAt,
  extractLocalDateAndTime,
  formatEventScheduleRu,
  formatZonedDateTimeShort,
  isRecurringKind,
  isValidTimezone,
  normalizeEventSchedule,
  normalizeTimezone,
} from './event-schedule.js?v=1.0.0';

const KIND_LABELS = Object.freeze({
  once: 'разовое',
  daily: 'каждый день',
  weekly: 'по дням',
  monthly: 'число месяца',
  interval: 'интервал',
});

const UNIT_LABELS = Object.freeze({
  minutes: 'минут',
  hours: 'часов',
  days: 'дней',
});

export function browserTimezone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidTimezone(tz) ? tz : 'UTC';
  } catch {
    return 'UTC';
  }
}

export function createEventConfigModalState(
  event,
  sessionKey,
  { hasOtherRecurring = false, defaultTimezone = '' } = {}
) {
  const tz = normalizeTimezone(
    event?.schedule?.timezone || defaultTimezone || browserTimezone(),
    'UTC'
  );
  const kind = EVENT_KINDS.includes(event?.schedule?.kind) ? event.schedule.kind : 'daily';
  const baseTs = Number(event?.schedule?.at || event?.nextFireAt || 0) || Date.now() + 3600_000;
  const localDt = extractLocalDateAndTime(baseTs, tz);
  const rawDays = Array.isArray(event?.schedule?.days) ? event.schedule.days : [1, 2, 3, 4, 5];
  const days = [...new Set(rawDays.map(Number).filter((d) => d >= 1 && d <= 7))].sort((a, b) => a - b);

  return {
    kind: 'event-config',
    sessionKey: String(sessionKey || ''),
    eventId: String(event?.id || ''),
    originalRecurring: Boolean(event?.recurring),
    hasOtherRecurring: Boolean(hasOtherRecurring),
    enabled: event?.enabled !== false,
    scheduleKind: kind,
    date: localDt.date,
    time: kind === 'once' ? localDt.time : String(event?.schedule?.time || '09:00'),
    days: days.length ? days : [1, 2, 3, 4, 5],
    dayOfMonth: String(event?.schedule?.dayOfMonth || 1),
    every: String(event?.schedule?.every || 1),
    unit: ['minutes', 'hours', 'days'].includes(event?.schedule?.unit) ? event.schedule.unit : 'hours',
    timezone: tz,
    label: String(event?.label || ''),
    prompt: String(event?.prompt || ''),
    confirmDelete: false,
    busy: false,
    error: '',
  };
}

export function buildScheduleDraftFromModal(m) {
  const kind = m.scheduleKind;
  if (kind === 'once') {
    return {
      kind: 'once',
      date: String(m.date || '').trim(),
      time: String(m.time || '').trim(),
      timezone: m.timezone,
    };
  }
  if (kind === 'daily') {
    return {
      kind: 'daily',
      time: String(m.time || '').trim(),
      timezone: m.timezone,
    };
  }
  if (kind === 'weekly') {
    return {
      kind: 'weekly',
      days: Array.isArray(m.days) ? [...m.days] : [],
      time: String(m.time || '').trim(),
      timezone: m.timezone,
    };
  }
  if (kind === 'monthly') {
    return {
      kind: 'monthly',
      dayOfMonth: Number(String(m.dayOfMonth || '').trim()),
      time: String(m.time || '').trim(),
      timezone: m.timezone,
    };
  }
  return {
    kind: 'interval',
    every: Number(String(m.every || '').trim()),
    unit: m.unit || 'hours',
    timezone: m.timezone,
  };
}

function buildTimezoneList(currentTz) {
  const local = browserTimezone();
  const seen = new Set();
  const out = [];
  for (const tz of [currentTz, local, ...COMMON_TIMEZONES]) {
    const clean = String(tz || '').trim();
    if (!clean || seen.has(clean) || !isValidTimezone(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function shortTzLabel(tz, maxW) {
  const raw = String(tz || 'utc').toLowerCase();
  const short = raw.includes('/') ? raw.split('/').pop() : raw;
  return fitText(short, Math.max(4, maxW), true);
}

export function buildEventConfigModal(ctx, m, modalCloseBtn, modalFooterPair) {
  if (!m || m.kind !== 'event-config') return null;
  const { state, draw, updateChatEvent, deleteChatEvent } = ctx;

  const w = Math.max(30, Math.min(state.cols - 4, 66));
  const innerW = Math.max(24, w - 6);
  const compact = innerW < 42;
  const x0 = 3;

  const now = Date.now();
  const rawSchedule = buildScheduleDraftFromModal(m);
  const norm = normalizeEventSchedule(rawSchedule, {
    defaultTimezone: m.timezone,
    now,
    allowPastOnce: !m.enabled,
  });
  const recurringBlocked = isRecurringKind(m.scheduleKind) && m.hasOtherRecurring && !m.originalRecurring;
  const cleanPrompt = String(m.prompt || '').trim();
  const validationError = recurringBlocked
    ? 'в этом чате уже есть регулярное событие'
    : !norm.ok
      ? String(norm.error || 'некорректное расписание').toLowerCase()
      : !cleanPrompt
        ? 'задача события не может быть пустой'
        : '';
  const nextFireAt = norm.ok && m.enabled ? computeNextFireAt(norm.schedule, now) : 0;

  const tzList = buildTimezoneList(m.timezone);
  const tzOptions = tzList.map((tz) => ({
    text: (tz === m.timezone ? '● ' : '  ') + tz.toLowerCase(),
    onActivate: () => {
      m.timezone = tz;
      m.error = '';
      m.confirmDelete = false;
      draw();
    },
  }));

  const kindOptions = EVENT_KINDS.map((k) => {
    const blocked = isRecurringKind(k) && m.hasOtherRecurring && !m.originalRecurring;
    const baseText = k === 'weekly' ? 'по дням недели' : KIND_LABELS[k];
    return {
      text: (m.scheduleKind === k ? '● ' : '  ') + baseText + (blocked ? ' · лимит 1' : ''),
      disabled: blocked,
      onActivate: () => {
        if (blocked) return;
        m.scheduleKind = k;
        m.error = '';
        m.confirmDelete = false;
        if (k === 'once' && !m.date) {
          const dt = extractLocalDateAndTime(Date.now() + 3600_000, m.timezone);
          m.date = dt.date;
          m.time = dt.time;
        }
        draw();
      },
    };
  });

  const unitOptions = ['minutes', 'hours', 'days'].map((u) => ({
    text: (m.unit === u ? '● ' : '  ') + UNIT_LABELS[u],
    onActivate: () => {
      m.unit = u;
      m.error = '';
      m.confirmDelete = false;
      draw();
    },
  }));

  const submit = async () => {
    if (m.busy || validationError || !norm.ok) return;
    m.busy = true;
    m.error = '';
    m.confirmDelete = false;
    draw();
    const res = await updateChatEvent?.(m.sessionKey, m.eventId, {
      enabled: Boolean(m.enabled),
      recurring: norm.recurring,
      schedule: norm.schedule,
      label: String(m.label || '').trim(),
      prompt: cleanPrompt,
    });
    if (state.modal !== m) return;
    m.busy = false;
    if (res?.ok) {
      state.modal = null;
      draw();
    } else {
      m.error = String(res?.error || 'не удалось сохранить событие').toLowerCase();
      draw();
    }
  };

  const handleDelete = async () => {
    if (m.busy) return;
    if (!m.confirmDelete) {
      m.confirmDelete = true;
      draw();
      return;
    }
    m.busy = true;
    m.error = '';
    draw();
    const res = await deleteChatEvent?.(m.sessionKey, m.eventId);
    if (state.modal !== m) return;
    m.busy = false;
    if (res?.ok) {
      state.modal = null;
      draw();
    } else {
      m.confirmDelete = false;
      m.error = String(res?.error || 'не удалось удалить событие').toLowerCase();
      draw();
    }
  };

  const body = [];
  let y = 2;

  // Row 1: status toggle + schedule type menu
  const statusTxt = m.enabled ? '[статус:вкл]' : '[статус:пауза]';
  const typeTxt = `[тип:${fitText(KIND_LABELS[m.scheduleKind] || 'событие', Math.max(8, innerW - 22), true)}]`;
  body.push({
    id: 'ev-status-btn',
    type: 'button',
    x: x0,
    y,
    text: statusTxt,
    color: m.enabled ? PALETTE.positive : PALETTE.muted,
    disabled: Boolean(m.busy),
    label: 'переключить статус события',
    onActivate: () => {
      m.enabled = !m.enabled;
      m.error = '';
      m.confirmDelete = false;
      draw();
    },
  });
  if (compact || textWidth(statusTxt) + 2 + textWidth(typeTxt) > innerW) {
    y += 1;
    body.push({
      id: 'ev-kind-menu',
      type: 'menu',
      x: x0,
      y,
      text: typeTxt,
      label: 'тип расписания',
      disabled: Boolean(m.busy),
      options: kindOptions,
    });
  } else {
    body.push({
      id: 'ev-kind-menu',
      type: 'menu',
      x: x0 + textWidth(statusTxt) + 2,
      y,
      text: typeTxt,
      label: 'тип расписания',
      disabled: Boolean(m.busy),
      options: kindOptions,
    });
  }
  y += 2;

  // Row 2..: schedule controls depending on scheduleKind
  const pushTimezoneMenu = (tx, ty, availW) => {
    const lbl = `[пояс:${shortTzLabel(m.timezone, Math.max(5, availW - 8))}]`;
    body.push({
      id: 'ev-tz-menu',
      type: 'menu',
      x: tx,
      y: ty,
      text: lbl,
      color: PALETTE.muted,
      label: 'часовой пояс',
      disabled: Boolean(m.busy),
      options: tzOptions,
    });
  };

  if (m.scheduleKind === 'once') {
    body.push(
      { id: 'ev-date-lbl', type: 'text', x: x0, y, width: 5, text: 'дата:', color: PALETTE.muted },
      {
        id: 'ev-date-in',
        type: 'input',
        x: x0 + 6,
        y,
        width: 11,
        value: m.date || '',
        placeholder: '2026-12-29',
        maxLength: 10,
        label: 'дата гггг-мм-дд',
        onInput: (v) => { m.date = v; m.error = ''; m.confirmDelete = false; },
        onSubmit: submit,
      }
    );
    if (compact) {
      y += 2;
      body.push(
        { id: 'ev-time-lbl', type: 'text', x: x0, y, width: 6, text: 'время:', color: PALETTE.muted },
        {
          id: 'ev-time-in',
          type: 'input',
          x: x0 + 7,
          y,
          width: 6,
          value: m.time || '',
          placeholder: '09:00',
          maxLength: 5,
          label: 'время чч:мм',
          onInput: (v) => { m.time = v; m.error = ''; m.confirmDelete = false; },
          onSubmit: submit,
        }
      );
      y += 2;
      pushTimezoneMenu(x0, y, innerW);
    } else {
      body.push(
        { id: 'ev-time-lbl', type: 'text', x: x0 + 19, y, width: 6, text: 'время:', color: PALETTE.muted },
        {
          id: 'ev-time-in',
          type: 'input',
          x: x0 + 26,
          y,
          width: 6,
          value: m.time || '',
          placeholder: '09:00',
          maxLength: 5,
          label: 'время чч:мм',
          onInput: (v) => { m.time = v; m.error = ''; m.confirmDelete = false; },
          onSubmit: submit,
        }
      );
      const tzX = x0 + 34;
      if (tzX + 12 <= x0 + innerW) {
        pushTimezoneMenu(tzX, y, x0 + innerW - tzX);
      } else {
        y += 2;
        pushTimezoneMenu(x0, y, innerW);
      }
    }
    y += 2;
  } else if (m.scheduleKind === 'daily') {
    body.push(
      { id: 'ev-time-lbl', type: 'text', x: x0, y, width: 6, text: 'время:', color: PALETTE.muted },
      {
        id: 'ev-time-in',
        type: 'input',
        x: x0 + 7,
        y,
        width: 6,
        value: m.time || '',
        placeholder: '09:00',
        maxLength: 5,
        label: 'время чч:мм',
        onInput: (v) => { m.time = v; m.error = ''; m.confirmDelete = false; },
        onSubmit: submit,
      }
    );
    if (compact) {
      y += 2;
      pushTimezoneMenu(x0, y, innerW);
    } else {
      pushTimezoneMenu(x0 + 15, y, Math.max(12, innerW - 15));
    }
    y += 2;
  } else if (m.scheduleKind === 'weekly') {
    const selectedSet = new Set(Array.isArray(m.days) ? m.days : []);
    let dx = x0;
    for (let d = 1; d <= 7; d++) {
      const btnTxt = `[${WEEKDAY_SHORT_RU[d]}]`;
      const bw = textWidth(btnTxt);
      if (dx + bw > x0 + innerW && dx > x0) {
        dx = x0;
        y += 1;
      }
      const on = selectedSet.has(d);
      body.push({
        id: `ev-day-${d}`,
        type: 'button',
        x: dx,
        y,
        text: btnTxt,
        color: on ? PALETTE.positive : PALETTE.dim,
        disabled: Boolean(m.busy),
        label: `день недели ${WEEKDAY_SHORT_RU[d]}`,
        onActivate: () => {
          const next = new Set(Array.isArray(m.days) ? m.days : []);
          if (next.has(d)) next.delete(d);
          else next.add(d);
          m.days = [...next].sort((a, b) => a - b);
          m.error = '';
          m.confirmDelete = false;
          draw();
        },
      });
      dx += bw + 1;
    }
    y += 2;
    body.push(
      { id: 'ev-time-lbl', type: 'text', x: x0, y, width: 6, text: 'время:', color: PALETTE.muted },
      {
        id: 'ev-time-in',
        type: 'input',
        x: x0 + 7,
        y,
        width: 6,
        value: m.time || '',
        placeholder: '09:00',
        maxLength: 5,
        label: 'время чч:мм',
        onInput: (v) => { m.time = v; m.error = ''; m.confirmDelete = false; },
        onSubmit: submit,
      }
    );
    if (compact) {
      y += 2;
      pushTimezoneMenu(x0, y, innerW);
    } else {
      pushTimezoneMenu(x0 + 15, y, Math.max(12, innerW - 15));
    }
    y += 2;
  } else if (m.scheduleKind === 'monthly') {
    body.push(
      { id: 'ev-dom-lbl', type: 'text', x: x0, y, width: 6, text: 'число:', color: PALETTE.muted },
      {
        id: 'ev-dom-in',
        type: 'input',
        x: x0 + 7,
        y,
        width: 4,
        value: String(m.dayOfMonth ?? ''),
        placeholder: '1',
        maxLength: 2,
        label: 'число месяца 1-31',
        onInput: (v) => { m.dayOfMonth = v; m.error = ''; m.confirmDelete = false; },
        onSubmit: submit,
      }
    );
    if (compact) {
      y += 2;
      body.push(
        { id: 'ev-time-lbl', type: 'text', x: x0, y, width: 6, text: 'время:', color: PALETTE.muted },
        {
          id: 'ev-time-in',
          type: 'input',
          x: x0 + 7,
          y,
          width: 6,
          value: m.time || '',
          placeholder: '09:00',
          maxLength: 5,
          label: 'время чч:мм',
          onInput: (v) => { m.time = v; m.error = ''; m.confirmDelete = false; },
          onSubmit: submit,
        }
      );
      y += 2;
      pushTimezoneMenu(x0, y, innerW);
    } else {
      body.push(
        { id: 'ev-time-lbl', type: 'text', x: x0 + 13, y, width: 6, text: 'время:', color: PALETTE.muted },
        {
          id: 'ev-time-in',
          type: 'input',
          x: x0 + 20,
          y,
          width: 6,
          value: m.time || '',
          placeholder: '09:00',
          maxLength: 5,
          label: 'время чч:мм',
          onInput: (v) => { m.time = v; m.error = ''; m.confirmDelete = false; },
          onSubmit: submit,
        }
      );
      pushTimezoneMenu(x0 + 28, y, Math.max(12, innerW - 28));
    }
    y += 2;
  } else {
    // interval
    body.push(
      { id: 'ev-every-lbl', type: 'text', x: x0, y, width: 7, text: 'каждые:', color: PALETTE.muted },
      {
        id: 'ev-every-in',
        type: 'input',
        x: x0 + 8,
        y,
        width: 6,
        value: String(m.every ?? ''),
        placeholder: '1',
        maxLength: 4,
        label: 'интервал',
        onInput: (v) => { m.every = v; m.error = ''; m.confirmDelete = false; },
        onSubmit: submit,
      },
      {
        id: 'ev-unit-menu',
        type: 'menu',
        x: x0 + 16,
        y,
        text: `[${UNIT_LABELS[m.unit] || 'часов'}]`,
        label: 'единица интервала',
        disabled: Boolean(m.busy),
        options: unitOptions,
      }
    );
    y += 2;
  }

  // Live preview / validation line
  let previewText = '';
  let previewColor = PALETTE.muted;
  if (m.error) {
    previewText = `ошибка: ${m.error}`;
    previewColor = PALETTE.negative;
  } else if (validationError) {
    previewText = validationError;
    previewColor = PALETTE.amber;
  } else if (!m.enabled) {
    previewText = `${formatEventScheduleRu(norm.schedule, { now })} · на паузе`;
    previewColor = PALETTE.dim;
  } else {
    const schedStr = formatEventScheduleRu(norm.schedule, { now });
    const nextStr = nextFireAt ? formatZonedDateTimeShort(nextFireAt, norm.schedule.timezone, now) : '';
    previewText = nextStr && norm.recurring ? `${schedStr} · далее: ${nextStr}` : `далее: ${schedStr}`;
    previewColor = PALETTE.muted;
  }
  const prevLines = wrapWords(previewText, innerW).slice(0, 2);
  for (let i = 0; i < prevLines.length; i++) {
    body.push({
      id: `ev-prev-${i}`,
      type: 'text',
      x: x0,
      y: y++,
      width: innerW,
      text: prevLines[i],
      color: previewColor,
    });
  }
  y += 1;

  // Label input
  body.push({ id: 'ev-lbl-t', type: 'text', x: x0, y, width: innerW, text: 'подпись:', color: PALETTE.muted });
  y += 1;
  body.push({
    id: 'ev-lbl-in',
    type: 'input',
    x: x0,
    y,
    width: innerW,
    value: m.label || '',
    placeholder: 'короткая подпись в чате…',
    maxLength: 80,
    label: 'подпись события',
    onInput: (v) => { m.label = v; m.error = ''; m.confirmDelete = false; },
    onSubmit: submit,
  });
  y += 2;

  // Prompt textarea
  body.push({ id: 'ev-prompt-t', type: 'text', x: x0, y, width: innerW, text: 'задача:', color: PALETTE.muted });
  y += 1;
  const maxTotalH = Math.max(14, state.rows - 2);
  const taH = Math.max(3, Math.min(6, maxTotalH - y - 2));
  body.push({
    id: 'ev-prompt-in',
    type: 'textarea',
    x: x0,
    y,
    width: innerW,
    height: taH,
    value: m.prompt || '',
    noUnderline: true,
    placeholder: 'текст задачи для Kurisu при срабатывании…',
    label: 'текст задачи события',
    onInput: (v) => { m.prompt = v; m.error = ''; m.confirmDelete = false; },
    onSubmit: submit,
  });
  y += taH + 1;

  const h = Math.min(maxTotalH, Math.max(14, y + 1));
  const x = Math.floor((state.cols - w) / 2);
  const topY = Math.floor((state.rows - h) / 2);

  // Footer: left [удалить] / [точно удалить?], right [отмена] · [сохранить]
  const delTxt = m.confirmDelete ? '[точно удалить?]' : '[удалить]';
  const okTxt = m.busy ? '[сохранение…]' : '[сохранить]';
  const cancelTxt = '[отмена]';
  const rightButtons = modalFooterPair(
    w,
    h,
    {
      id: 'ev-cancel',
      text: cancelTxt,
      disabled: Boolean(m.busy),
      onActivate: () => {
        state.modal = null;
        draw();
      },
    },
    {
      id: 'ev-save',
      text: okTxt,
      intent: 'success',
      disabled: Boolean(m.busy || validationError),
      onActivate: submit,
    },
    'ev-act-dot'
  );

  const footerItems = [];
  const delW = textWidth(delTxt);
  const rightMinX = Math.min(...rightButtons.map((b) => b.x));
  if (2 + delW + 1 < rightMinX) {
    footerItems.push({
      id: 'ev-del',
      type: 'button',
      x: 2,
      y: h - 1,
      text: delTxt,
      intent: 'danger',
      bg: PALETTE.background,
      disabled: Boolean(m.busy),
      label: 'удалить событие',
      onActivate: handleDelete,
    });
  } else {
    // Narrow fallback: omit [отмена] on bottom rail (user has [×] and Esc) so [удалить] and [сохранить] fit cleanly
    const okW = textWidth(okTxt);
    footerItems.push(
      {
        id: 'ev-del',
        type: 'button',
        x: 2,
        y: h - 1,
        text: delTxt,
        intent: 'danger',
        bg: PALETTE.background,
        disabled: Boolean(m.busy),
        label: 'удалить событие',
        onActivate: handleDelete,
      },
      {
        id: 'ev-save',
        type: 'button',
        x: Math.max(2 + delW + 1, w - okW - 2),
        y: h - 1,
        text: okTxt,
        intent: 'success',
        bg: PALETTE.background,
        disabled: Boolean(m.busy || validationError),
        label: 'сохранить событие',
        onActivate: submit,
      }
    );
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y: topY,
      width: w,
      height: h,
      label: 'настройка события',
      onDismiss: () => {
        if (m.busy) return;
        state.modal = null;
        draw();
      },
      items: [
        { id: 'ev-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'настройка события', color: PALETTE.muted },
        modalCloseBtn('ev-close', w, () => {
          if (m.busy) return;
          state.modal = null;
          draw();
        }),
        ...body,
        ...footerItems,
      ],
    };
  }

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y: topY,
    width: w,
    height: h,
    label: 'настройка события',
    onDismiss: () => {
      if (m.busy) return;
      state.modal = null;
      draw();
    },
    items: [
      { id: 'ev-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'настройка события', color: PALETTE.muted },
      modalCloseBtn('ev-close', w, () => {
        if (m.busy) return;
        state.modal = null;
        draw();
      }),
      ...body,
      ...footerItems,
      ...rightButtons,
    ],
  };
}
