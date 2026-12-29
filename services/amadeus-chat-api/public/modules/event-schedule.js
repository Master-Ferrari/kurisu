// Shared schedule parsing, validation, DST-safe next-fire computation, and Russian formatting
// for Amadeus chat events. Runs identically in Node.js (server) and browser (Web UI).

export const EVENT_KINDS = Object.freeze(["once", "daily", "weekly", "monthly", "interval"]);
export const RECURRING_KINDS = Object.freeze(["daily", "weekly", "monthly", "interval"]);
export const INTERVAL_UNITS = Object.freeze(["minutes", "hours", "days"]);
export const WEEKDAY_SHORT_RU = Object.freeze(["", "пн", "вт", "ср", "чт", "пт", "сб", "вс"]);

export const COMMON_TIMEZONES = Object.freeze([
  "Europe/Moscow",
  "Europe/Kaliningrad",
  "Europe/Samara",
  "Asia/Yekaterinburg",
  "Asia/Omsk",
  "Asia/Novosibirsk",
  "Asia/Krasnoyarsk",
  "Asia/Irkutsk",
  "Asia/Yakutsk",
  "Asia/Vladivostok",
  "Europe/Minsk",
  "Europe/Kyiv",
  "Asia/Almaty",
  "Asia/Tbilisi",
  "Asia/Yerevan",
  "Asia/Dubai",
  "Europe/Berlin",
  "Europe/London",
  "America/New_York",
  "America/Los_Angeles",
  "Asia/Tokyo",
  "UTC",
]);

const MAX_INTERVAL_MINUTES = 365 * 24 * 60;
const DTF_CACHE = new Map();

function getDtf(timeZone) {
  let dtf = DTF_CACHE.get(timeZone);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    if (DTF_CACHE.size > 128) DTF_CACHE.clear();
    DTF_CACHE.set(timeZone, dtf);
  }
  return dtf;
}

export function isValidTimezone(tz) {
  const s = String(tz || "").trim();
  if (!s || s.length > 80) return false;
  try {
    getDtf(s);
    return true;
  } catch {
    return false;
  }
}

export function normalizeTimezone(tz, fallback = "UTC") {
  const s = String(tz || "").trim();
  if (s && isValidTimezone(s)) return s;
  const fb = String(fallback || "UTC").trim();
  return isValidTimezone(fb) ? fb : "UTC";
}

export function getZonedParts(utcMs, timeZone) {
  const tz = normalizeTimezone(timeZone);
  const parts = getDtf(tz).formatToParts(new Date(Number(utcMs) || 0));
  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = Number(p.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: (map.hour || 0) % 24,
    minute: map.minute || 0,
    second: map.second || 0,
  };
}

export function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function getIsoWeekday(year, month, day) {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

function addCalendarDays(year, month, day, delta) {
  const d = new Date(Date.UTC(year, month - 1, day + delta));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

export function zonedLocalToUtcMs({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  const tz = normalizeTimezone(timeZone);
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = targetUtc;
  for (let i = 0; i < 3; i++) {
    const p = getZonedParts(guess, tz);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = targetUtc - asUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function parseTimeHHMM(raw) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(raw || "").trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return {
    hour,
    minute,
    text: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

export function parseDateYYYYMMDD(raw) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(raw || "").trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  return {
    year,
    month,
    day,
    text: `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
  };
}

export function isRecurringKind(kind) {
  return RECURRING_KINDS.includes(String(kind || ""));
}

export function normalizeEventSchedule(raw, { defaultTimezone = "UTC", now = Date.now(), allowPastOnce = false } = {}) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const fallbackTz = normalizeTimezone(defaultTimezone, "UTC");
  const rawTz = obj.timezone !== undefined && obj.timezone !== null && String(obj.timezone).trim() !== ""
    ? String(obj.timezone).trim()
    : "";
  if (rawTz && !isValidTimezone(rawTz)) {
    return { ok: false, error: `Некорректный часовой пояс: "${rawTz}". Укажи IANA-зону, например Europe/Moscow или UTC.` };
  }
  const timezone = rawTz || fallbackTz;
  const kind = String(obj.kind || (obj.at !== undefined || obj.date !== undefined ? "once" : "")).trim().toLowerCase();

  if (!EVENT_KINDS.includes(kind)) {
    return { ok: false, error: "Укажи тип расписания: once, daily, weekly, monthly или interval." };
  }

  if (kind === "once") {
    let atMs = 0;
    if (obj.date !== undefined && String(obj.date).trim() !== "") {
      const parsedDate = parseDateYYYYMMDD(obj.date);
      if (!parsedDate) {
        return { ok: false, error: "Дата должна быть в формате ГГГГ-ММ-ДД (например 2026-12-29)." };
      }
      const parsedTime = parseTimeHHMM(obj.time ?? "09:00");
      if (!parsedTime) {
        return { ok: false, error: "Время должно быть в формате ЧЧ:ММ (например 09:00)." };
      }
      atMs = zonedLocalToUtcMs(
        {
          year: parsedDate.year,
          month: parsedDate.month,
          day: parsedDate.day,
          hour: parsedTime.hour,
          minute: parsedTime.minute,
          second: 0,
        },
        timezone
      );
    } else if (obj.at !== undefined && obj.at !== null && String(obj.at).trim() !== "") {
      const parsed = typeof obj.at === "number" ? obj.at : Date.parse(String(obj.at));
      if (!Number.isFinite(parsed)) {
        return { ok: false, error: "Параметр at должен быть корректным ISO-8601 временем или unix ms." };
      }
      atMs = Math.round(parsed);
    } else {
      return { ok: false, error: "Для разового события укажи дату/время (date + time) или at." };
    }
    if (!allowPastOnce && atMs <= now) {
      return { ok: false, error: "Время разового события должно быть в будущем." };
    }
    return {
      ok: true,
      recurring: false,
      schedule: { kind: "once", at: atMs, timezone },
    };
  }

  if (kind === "daily") {
    const parsedTime = parseTimeHHMM(obj.time);
    if (!parsedTime) {
      return { ok: false, error: "Укажи время в формате ЧЧ:ММ (например 09:00)." };
    }
    return {
      ok: true,
      recurring: true,
      schedule: { kind: "daily", time: parsedTime.text, timezone },
    };
  }

  if (kind === "weekly") {
    const parsedTime = parseTimeHHMM(obj.time);
    if (!parsedTime) {
      return { ok: false, error: "Укажи время в формате ЧЧ:ММ (например 09:00)." };
    }
    const rawDays = Array.isArray(obj.days) ? obj.days : [];
    const days = [...new Set(rawDays.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort(
      (a, b) => a - b
    );
    if (!days.length) {
      return { ok: false, error: "Выбери хотя бы один день недели (1..7, где 1 — пн, 7 — вс)." };
    }
    return {
      ok: true,
      recurring: true,
      schedule: { kind: "weekly", days, time: parsedTime.text, timezone },
    };
  }

  if (kind === "monthly") {
    const parsedTime = parseTimeHHMM(obj.time);
    if (!parsedTime) {
      return { ok: false, error: "Укажи время в формате ЧЧ:ММ (например 09:00)." };
    }
    const dayOfMonth = Number(obj.dayOfMonth);
    if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) {
      return { ok: false, error: "Число месяца (dayOfMonth) должно быть целым от 1 до 31." };
    }
    return {
      ok: true,
      recurring: true,
      schedule: { kind: "monthly", dayOfMonth, time: parsedTime.text, timezone },
    };
  }

  // kind === "interval"
  const unit = String(obj.unit || "hours").trim().toLowerCase();
  if (!INTERVAL_UNITS.includes(unit)) {
    return { ok: false, error: "Единица интервала должна быть minutes, hours или days." };
  }
  const every = Number(obj.every);
  if (!Number.isInteger(every) || every < 1) {
    return { ok: false, error: "Интервал (every) должен быть целым числом >= 1." };
  }
  const totalMinutes = unit === "minutes" ? every : unit === "hours" ? every * 60 : every * 24 * 60;
  if (totalMinutes > MAX_INTERVAL_MINUTES) {
    return { ok: false, error: "Интервал слишком большой (максимум 365 дней)." };
  }
  const anchorAt = Number.isFinite(Number(obj.anchorAt)) && Number(obj.anchorAt) > 0
    ? Math.round(Number(obj.anchorAt))
    : Math.round(now);
  return {
    ok: true,
    recurring: true,
    schedule: { kind: "interval", every, unit, anchorAt, timezone },
  };
}

export function computeNextFireAt(schedule, afterMs = Date.now()) {
  if (!schedule || typeof schedule !== "object") return 0;
  const after = Number(afterMs) || Date.now();
  const kind = String(schedule.kind || "");

  if (kind === "once") {
    return Number(schedule.at) || 0;
  }

  if (kind === "interval") {
    const every = Math.max(1, Math.round(Number(schedule.every) || 1));
    const unitMs =
      schedule.unit === "minutes"
        ? 60_000
        : schedule.unit === "days"
          ? 86_400_000
          : 3_600_000;
    const stepMs = every * unitMs;
    const anchor = Number(schedule.anchorAt) || 0;
    if (anchor > 0) {
      if (anchor > after) return anchor;
      const steps = Math.floor((after - anchor) / stepMs) + 1;
      return anchor + steps * stepMs;
    }
    return after + stepMs;
  }

  const tz = normalizeTimezone(schedule.timezone, "UTC");
  const parsedTime = parseTimeHHMM(schedule.time);
  if (!parsedTime) return 0;
  const nowLocal = getZonedParts(after, tz);

  if (kind === "daily") {
    for (let offset = 0; offset <= 3; offset++) {
      const cal = addCalendarDays(nowLocal.year, nowLocal.month, nowLocal.day, offset);
      const ts = zonedLocalToUtcMs({ ...cal, hour: parsedTime.hour, minute: parsedTime.minute, second: 0 }, tz);
      if (ts > after) return ts;
    }
    return 0;
  }

  if (kind === "weekly") {
    const daysSet = new Set(Array.isArray(schedule.days) ? schedule.days.map(Number) : []);
    if (!daysSet.size) return 0;
    for (let offset = 0; offset <= 9; offset++) {
      const cal = addCalendarDays(nowLocal.year, nowLocal.month, nowLocal.day, offset);
      if (!daysSet.has(getIsoWeekday(cal.year, cal.month, cal.day))) continue;
      const ts = zonedLocalToUtcMs({ ...cal, hour: parsedTime.hour, minute: parsedTime.minute, second: 0 }, tz);
      if (ts > after) return ts;
    }
    return 0;
  }

  if (kind === "monthly") {
    const dom = Math.max(1, Math.min(31, Math.round(Number(schedule.dayOfMonth) || 1)));
    const baseMonth = nowLocal.year * 12 + (nowLocal.month - 1);
    for (let offset = 0; offset <= 14; offset++) {
      const totalM = baseMonth + offset;
      const year = Math.floor(totalM / 12);
      const month = (totalM % 12) + 1;
      const day = Math.min(dom, daysInMonth(year, month));
      const ts = zonedLocalToUtcMs({ year, month, day, hour: parsedTime.hour, minute: parsedTime.minute, second: 0 }, tz);
      if (ts > after) return ts;
    }
    return 0;
  }

  return 0;
}

function pluralRu(n, one, few, many) {
  const abs = Math.abs(Math.round(n)) % 100;
  const rem = abs % 10;
  if (abs >= 11 && abs <= 19) return many;
  if (rem === 1) return one;
  if (rem >= 2 && rem <= 4) return few;
  return many;
}

export function formatZonedDateTimeShort(utcMs, timeZone, nowMs = Date.now()) {
  const ts = Number(utcMs) || 0;
  if (!ts) return "";
  const tz = normalizeTimezone(timeZone, "UTC");
  const p = getZonedParts(ts, tz);
  const nowP = getZonedParts(nowMs, tz);
  const hhmm = `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  if (p.year === nowP.year && p.month === nowP.month && p.day === nowP.day) {
    return `сегодня в ${hhmm}`;
  }
  const tom = addCalendarDays(nowP.year, nowP.month, nowP.day, 1);
  if (p.year === tom.year && p.month === tom.month && p.day === tom.day) {
    return `завтра в ${hhmm}`;
  }
  const dd = String(p.day).padStart(2, "0");
  const mm = String(p.month).padStart(2, "0");
  if (p.year === nowP.year) {
    return `${dd}.${mm} в ${hhmm}`;
  }
  return `${dd}.${mm}.${p.year} в ${hhmm}`;
}

export function formatEventScheduleRu(schedule, { now = Date.now() } = {}) {
  if (!schedule || typeof schedule !== "object") return "событие";
  const kind = String(schedule.kind || "");

  if (kind === "once") {
    return formatZonedDateTimeShort(schedule.at, schedule.timezone, now) || "разовое событие";
  }

  if (kind === "daily") {
    return `каждый день в ${schedule.time || "09:00"}`;
  }

  if (kind === "weekly") {
    const days = [...new Set((Array.isArray(schedule.days) ? schedule.days : []).map(Number))]
      .filter((d) => d >= 1 && d <= 7)
      .sort((a, b) => a - b);
    const sig = days.join(",");
    const time = schedule.time || "09:00";
    if (sig === "1,2,3,4,5,6,7") return `каждый день в ${time}`;
    if (sig === "1,2,3,4,5") return `по будням в ${time}`;
    if (sig === "6,7") return `по выходным в ${time}`;
    const names = days.map((d) => WEEKDAY_SHORT_RU[d]).filter(Boolean).join(", ");
    return `${names || "по дням"} в ${time}`;
  }

  if (kind === "monthly") {
    return `${Number(schedule.dayOfMonth) || 1}-го числа в ${schedule.time || "09:00"}`;
  }

  if (kind === "interval") {
    const every = Math.max(1, Math.round(Number(schedule.every) || 1));
    if (schedule.unit === "minutes") {
      if (every === 1) return "каждую минуту";
      return `каждые ${every} ${pluralRu(every, "минуту", "минуты", "минут")}`;
    }
    if (schedule.unit === "days") {
      if (every === 1) return "каждый день";
      return `каждые ${every} ${pluralRu(every, "день", "дня", "дней")}`;
    }
    if (every === 1) return "каждый час";
    return `каждые ${every} ${pluralRu(every, "час", "часа", "часов")}`;
  }

  return "событие";
}

export function extractLocalDateAndTime(utcMs, timeZone) {
  const p = getZonedParts(Number(utcMs) || Date.now(), normalizeTimezone(timeZone, "UTC"));
  return {
    date: `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`,
    time: `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`,
  };
}
