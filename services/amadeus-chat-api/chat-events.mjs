import crypto from "node:crypto";
import {
  computeNextFireAt,
  formatEventScheduleRu,
  formatZonedDateTimeShort,
  isValidTimezone,
  normalizeEventSchedule,
  normalizeTimezone,
} from "./public/modules/event-schedule.js";
import { formatWaitDuration } from "./chat-waits.mjs";

export const MAX_RECURRING_EVENTS_PER_SESSION = 1;
const MAX_SAFE_TIMEOUT_MS = 24 * 3600 * 1000;
const RECURRING_MISSED_GRACE_MS = 15 * 60 * 1000;

function safeJsonParse(raw, fallback) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeLabel(raw, maxLen = 80) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function serverDefaultTimezone() {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return isValidTimezone(tz) ? tz : "UTC";
  } catch {
    return "UTC";
  }
}

export function createChatEvents({
  db,
  hasActiveRun,
  startWakeupTurn,
  notify,
  clock = () => Date.now(),
}) {
  const sql = db.rawDb;

  sql.exec(`
    CREATE TABLE IF NOT EXISTS chat_events (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      recurring INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      schedule_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      next_fire_at INTEGER NOT NULL DEFAULT 0,
      last_fired_at INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_chat_events_session
      ON chat_events(session_key, created_at ASC);

    CREATE INDEX IF NOT EXISTS idx_chat_events_owner
      ON chat_events(owner, created_at ASC);

    CREATE TABLE IF NOT EXISTS owner_timezones (
      owner TEXT PRIMARY KEY,
      timezone TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);

  const insertStmt = sql.prepare(
    `INSERT INTO chat_events(
      id, session_key, owner, recurring, enabled, schedule_json, payload_json,
      created_at, updated_at, next_fire_at, last_fired_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const updateStmt = sql.prepare(
    `UPDATE chat_events
     SET recurring = ?, enabled = ?, schedule_json = ?, payload_json = ?,
         updated_at = ?, next_fire_at = ?, last_fired_at = ?
     WHERE id = ?`
  );
  const deleteStmt = sql.prepare("DELETE FROM chat_events WHERE id = ?");
  const selectAllStmt = sql.prepare("SELECT * FROM chat_events ORDER BY created_at ASC");

  const upsertTzStmt = sql.prepare(
    "INSERT INTO owner_timezones(owner, timezone, updated_at) VALUES (?, ?, ?) ON CONFLICT(owner) DO UPDATE SET timezone = excluded.timezone, updated_at = excluded.updated_at"
  );
  const selectAllTzStmt = sql.prepare("SELECT owner, timezone FROM owner_timezones");

  /** @type {Map<string, object>} id -> live record */
  const events = new Map();
  /** @type {Map<string, string>} owner -> IANA timezone */
  const ownerTimezones = new Map();
  for (const row of selectAllTzStmt.all()) {
    if (row?.owner && isValidTimezone(row.timezone)) {
      ownerTimezones.set(String(row.owner), String(row.timezone));
    }
  }

  let stopped = false;
  let paused = false;

  function rememberOwnerTimezone(owner, timezone) {
    const own = String(owner || "").trim();
    const tz = String(timezone || "").trim();
    if (!own || !tz || !isValidTimezone(tz)) return false;
    if (ownerTimezones.get(own) === tz) return true;
    ownerTimezones.set(own, tz);
    try {
      upsertTzStmt.run(own, tz, clock());
    } catch {}
    return true;
  }

  function getOwnerTimezone(owner) {
    const own = String(owner || "").trim();
    return ownerTimezones.get(own) || serverDefaultTimezone();
  }

  function persistRecord(record) {
    try {
      updateStmt.run(
        record.recurring ? 1 : 0,
        record.enabled ? 1 : 0,
        JSON.stringify(record.schedule),
        JSON.stringify(record.payload),
        Number(record.updatedAt || clock()),
        Number(record.nextFireAt || 0),
        Number(record.lastFiredAt || 0),
        record.id
      );
    } catch {}
  }

  function clearTimerHandle(record) {
    if (record?.timerHandle) {
      clearTimeout(record.timerHandle);
      record.timerHandle = null;
    }
  }

  function recordsForSession(sessionKey, owner) {
    const sk = String(sessionKey || "");
    const own = String(owner || "");
    const out = [];
    for (const r of events.values()) {
      if (r.sessionKey === sk && r.owner === own) out.push(r);
    }
    // Recurring event first, then one-shot sorted by nextFireAt, then createdAt
    out.sort((a, b) => {
      if (a.recurring !== b.recurring) return a.recurring ? -1 : 1;
      const fa = Number(a.nextFireAt || 0) || Number.MAX_SAFE_INTEGER;
      const fb = Number(b.nextFireAt || 0) || Number.MAX_SAFE_INTEGER;
      if (fa !== fb) return fa - fb;
      return a.createdAt - b.createdAt;
    });
    return out;
  }

  function serializeEvent(record) {
    const now = clock();
    return {
      id: record.id,
      recurring: Boolean(record.recurring),
      enabled: Boolean(record.enabled),
      schedule: { ...record.schedule },
      scheduleText: formatEventScheduleRu(record.schedule, { now }),
      label: String(record.payload.label || ""),
      prompt: String(record.payload.prompt || ""),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      nextFireAt: record.enabled ? Number(record.nextFireAt || 0) : 0,
      lastFiredAt: Number(record.lastFiredAt || 0),
    };
  }

  function list(sessionKey, owner) {
    return recordsForSession(sessionKey, owner).map(serializeEvent);
  }

  function notifySession(owner, sessionKey) {
    try {
      notify?.(String(owner), String(sessionKey), list(sessionKey, owner));
    } catch {}
  }

  function removeRecord(record, shouldNotify = true) {
    clearTimerHandle(record);
    events.delete(record.id);
    try {
      deleteStmt.run(record.id);
    } catch {}
    if (shouldNotify) {
      notifySession(record.owner, record.sessionKey);
    }
  }

  function armEvent(record) {
    clearTimerHandle(record);
    if (stopped || paused || !record.enabled || record.payload.ready) return;
    if (!Number.isFinite(record.nextFireAt) || record.nextFireAt <= 0) return;
    const remMs = record.nextFireAt - clock();
    if (remMs <= 0) {
      record.payload.ready = true;
      persistRecord(record);
      tryFire(record);
      return;
    }
    const waitMs = Math.min(remMs, MAX_SAFE_TIMEOUT_MS);
    record.timerHandle = setTimeout(() => {
      record.timerHandle = null;
      if (stopped || paused || !events.has(record.id) || !record.enabled) return;
      if (record.nextFireAt - clock() > 50) {
        armEvent(record);
        return;
      }
      record.payload.ready = true;
      persistRecord(record);
      tryFire(record);
    }, waitMs);
    record.timerHandle.unref?.();
  }

  function buildWakeupPrompt(record, firedAt) {
    const task = String(record.payload.prompt || record.payload.label || "Событие сработало.").trim();
    const tz = normalizeTimezone(record.schedule?.timezone, getOwnerTimezone(record.owner));
    if (record.recurring) {
      const sched = formatEventScheduleRu(record.schedule, { now: firedAt });
      return [
        `[Событие Amadeus: сработало регулярное событие ${record.id}]`,
        `Расписание: ${sched} · ${tz}`,
        `Задача события: ${task}`,
        "",
        "[Выполни запланированное действие и ответь пользователю, если требуется.]",
      ].join("\n");
    }
    const when = formatZonedDateTimeShort(record.schedule?.at || firedAt, tz, firedAt);
    return [
      `[Событие Amadeus: сработало событие ${record.id}]`,
      `Время: ${when} · ${tz}`,
      `Задача события: ${task}`,
      "",
      "[Выполни запланированное действие и ответь пользователю, если требуется.]",
    ].join("\n");
  }

  function tryFire(record) {
    if (!record || stopped || paused || record.firing || !record.enabled) return false;
    if (!events.has(record.id)) return false;

    const callerSess = db.getSession(record.sessionKey, record.owner);
    if (!callerSess) {
      removeRecord(record, false);
      return false;
    }

    if (hasActiveRun(record.sessionKey)) {
      if (!record.payload.ready) {
        record.payload.ready = true;
        persistRecord(record);
      }
      return false;
    }

    record.firing = true;
    clearTimerHandle(record);
    const now = clock();
    const wakeupPrompt = buildWakeupPrompt(record, now);
    const label = String(record.payload.label || record.payload.prompt || "событие").slice(0, 80);

    if (record.recurring) {
      record.lastFiredAt = now;
      record.updatedAt = now;
      record.payload.ready = false;
      record.nextFireAt = computeNextFireAt(record.schedule, now);
      persistRecord(record);
      record.firing = false;
      armEvent(record);
      notifySession(record.owner, record.sessionKey);
    } else {
      removeRecord(record, true);
    }

    try {
      startWakeupTurn({
        sessionKey: record.sessionKey,
        owner: record.owner,
        text: wakeupPrompt,
        skipUserMessage: true,
        origin: {
          source: "event",
          eventId: record.id,
          recurring: Boolean(record.recurring),
          label,
        },
        clientId: String(record.payload.clientId || ""),
        mcpApprovalClient: String(record.payload.mcpApprovalClient || ""),
      });
      return true;
    } catch {
      return false;
    }
  }

  function resolveScheduleInput({ schedule, at, timezone, recurring, owner, now, allowPastOnce = false }) {
    const defaultTz = getOwnerTimezone(owner);
    let rawSchedule = schedule && typeof schedule === "object" ? { ...schedule } : null;
    if (!rawSchedule && at !== undefined && at !== null && String(at).trim() !== "") {
      rawSchedule = { kind: "once", at };
    }
    if (!rawSchedule) {
      return { ok: false, error: "Укажи расписание события (schedule) или время at." };
    }
    if (!rawSchedule.timezone && timezone) {
      rawSchedule.timezone = timezone;
    }
    const norm = normalizeEventSchedule(rawSchedule, {
      defaultTimezone: defaultTz,
      now,
      allowPastOnce,
    });
    if (!norm.ok) return norm;
    if (recurring === true && !norm.recurring) {
      return { ok: false, error: "Для регулярного события укажи расписание daily, weekly, monthly или interval." };
    }
    if (recurring === false && norm.recurring) {
      return { ok: false, error: "Для разового события укажи расписание kind: 'once' (или параметр at)." };
    }
    return norm;
  }

  function createEvent({
    owner,
    callerKey,
    schedule,
    at,
    timezone,
    recurring,
    prompt = "",
    label = "",
    enabled = true,
    clientId = "",
    mcpApprovalClient = "",
  }) {
    const own = String(owner || "");
    const sk = String(callerKey || "");
    if (!sk || !own) {
      return { ok: false, error: "Не указан диалог для события." };
    }
    const now = clock();
    const norm = resolveScheduleInput({
      schedule,
      at,
      timezone,
      recurring,
      owner: own,
      now,
      allowPastOnce: enabled === false,
    });
    if (!norm.ok) return norm;

    const cleanPrompt = String(prompt || "").trim().slice(0, 2000);
    if (!cleanPrompt) {
      return { ok: false, error: "Укажи текст задачи (prompt), с которым событие должно разбудить диалог." };
    }
    const cleanLabel = normalizeLabel(label || cleanPrompt, 80);

    if (norm.recurring) {
      const existingRecurring = recordsForSession(sk, own).filter((r) => r.recurring);
      if (existingRecurring.length >= MAX_RECURRING_EVENTS_PER_SESSION) {
        const cur = existingRecurring[0];
        return {
          ok: false,
          error: `В диалоге может быть максимум ${MAX_RECURRING_EVENTS_PER_SESSION} регулярное событие (уже есть ${cur.id}: «${cur.payload.label}»). Обнови его через update_event или удали через delete_event.`,
        };
      }
    }

    const isEnabled = enabled !== false;
    const nextFireAt = isEnabled ? computeNextFireAt(norm.schedule, now) : 0;
    if (isEnabled && (!Number.isFinite(nextFireAt) || nextFireAt <= now)) {
      return { ok: false, error: "Не удалось вычислить следующее время срабатывания события." };
    }

    const id = `ev_${crypto.randomBytes(6).toString("hex")}`;
    const payload = {
      prompt: cleanPrompt,
      label: cleanLabel,
      ready: false,
      clientId: String(clientId || ""),
      mcpApprovalClient: String(mcpApprovalClient || ""),
    };
    const record = {
      id,
      sessionKey: sk,
      owner: own,
      recurring: norm.recurring,
      enabled: isEnabled,
      schedule: norm.schedule,
      payload,
      createdAt: now,
      updatedAt: now,
      nextFireAt,
      lastFiredAt: 0,
      timerHandle: null,
      firing: false,
    };

    insertStmt.run(
      id,
      sk,
      own,
      record.recurring ? 1 : 0,
      record.enabled ? 1 : 0,
      JSON.stringify(record.schedule),
      JSON.stringify(record.payload),
      now,
      now,
      record.nextFireAt,
      0
    );
    events.set(id, record);
    if (record.enabled) armEvent(record);
    notifySession(own, sk);

    return { ok: true, event: serializeEvent(record) };
  }

  function updateEvent(sessionKey, owner, eventId, patch = {}) {
    const sk = String(sessionKey || "");
    const own = String(owner || "");
    const id = String(eventId || "").trim();
    const record = events.get(id);
    if (!record || record.sessionKey !== sk || record.owner !== own) {
      return { ok: false, error: "Событие не найдено." };
    }
    const now = clock();
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : record.enabled;

    let nextSchedule = record.schedule;
    let nextRecurring = record.recurring;
    const hasSchedulePatch =
      patch.schedule !== undefined || patch.at !== undefined || patch.timezone !== undefined;

    if (hasSchedulePatch) {
      let scheduleArg = patch.schedule;
      if (!scheduleArg && patch.at === undefined && patch.timezone !== undefined) {
        scheduleArg = { ...record.schedule, timezone: patch.timezone };
      }
      const norm = resolveScheduleInput({
        schedule: scheduleArg,
        at: patch.at,
        timezone: patch.timezone,
        recurring: patch.recurring,
        owner: own,
        now,
        allowPastOnce: !nextEnabled,
      });
      if (!norm.ok) return norm;
      nextSchedule = norm.schedule;
      nextRecurring = norm.recurring;
    } else if (patch.recurring !== undefined && Boolean(patch.recurring) !== record.recurring) {
      return { ok: false, error: "При смене типа события передай новое расписание (schedule)." };
    }

    if (nextRecurring && !record.recurring) {
      const otherRecurring = recordsForSession(sk, own).find((r) => r.recurring && r.id !== record.id);
      if (otherRecurring) {
        return {
          ok: false,
          error: `В диалоге уже есть регулярное событие (${otherRecurring.id}). Сначала удали его или оставь это событие разовым.`,
        };
      }
    }

    let nextPrompt = record.payload.prompt;
    if (patch.prompt !== undefined) {
      const cleanPrompt = String(patch.prompt || "").trim().slice(0, 2000);
      if (!cleanPrompt) {
        return { ok: false, error: "Текст задачи (prompt) не может быть пустым." };
      }
      nextPrompt = cleanPrompt;
    }

    let nextLabel = record.payload.label;
    if (patch.label !== undefined) {
      const cleanLabel = normalizeLabel(patch.label, 80);
      nextLabel = cleanLabel || normalizeLabel(nextPrompt, 80);
    } else if (patch.prompt !== undefined && record.payload.label === normalizeLabel(record.payload.prompt, 80)) {
      nextLabel = normalizeLabel(nextPrompt, 80);
    }

    let nextFireAt = 0;
    if (nextEnabled) {
      if (!nextRecurring && !hasSchedulePatch && record.schedule.at <= now) {
        return { ok: false, error: "Время разового события уже в прошлом — укажи новую дату и время." };
      }
      nextFireAt = computeNextFireAt(nextSchedule, now);
      if (!Number.isFinite(nextFireAt) || nextFireAt <= now) {
        return { ok: false, error: "Время следующего срабатывания должно быть в будущем." };
      }
    }

    clearTimerHandle(record);
    record.recurring = nextRecurring;
    record.enabled = nextEnabled;
    record.schedule = nextSchedule;
    record.payload.prompt = nextPrompt;
    record.payload.label = nextLabel;
    record.payload.ready = false;
    record.updatedAt = now;
    record.nextFireAt = nextFireAt;

    persistRecord(record);
    if (record.enabled) armEvent(record);
    notifySession(own, sk);

    return { ok: true, event: serializeEvent(record) };
  }

  function deleteEvent(sessionKey, owner, { eventId = "", all = false } = {}) {
    const sk = String(sessionKey || "");
    const own = String(owner || "");
    const listForSess = recordsForSession(sk, own);
    if (all) {
      for (const r of listForSess) removeRecord(r, false);
      if (listForSess.length) notifySession(own, sk);
      return { ok: true, deleted: listForSess.length };
    }
    const targetId = String(eventId || "").trim();
    if (!targetId) {
      return { ok: false, error: "Укажи eventId или передай all: true." };
    }
    const match = listForSess.find((r) => r.id === targetId);
    if (!match) {
      return { ok: false, error: "Событие не найдено." };
    }
    removeRecord(match, true);
    return { ok: true, deleted: 1, eventId: targetId };
  }

  function onTurnFinished(sessionKey, owner) {
    if (stopped || paused) return;
    const sk = String(sessionKey || "");
    const own = String(owner || "");
    const ownEvents = recordsForSession(sk, own);
    for (const record of ownEvents) {
      if (record.enabled && record.payload.ready && !record.firing) {
        if (tryFire(record)) break;
      }
    }
  }

  function onSessionDeleted(sessionKey, owner) {
    const sk = String(sessionKey || "");
    const own = String(owner || "");
    for (const r of recordsForSession(sk, own)) {
      removeRecord(r, false);
    }
  }

  function formatActiveHint(sessionKey, owner) {
    const listForSess = recordsForSession(sessionKey, owner);
    if (!listForSess.length) return "";
    const now = clock();
    const parts = listForSess.map((r) => {
      const sched = formatEventScheduleRu(r.schedule, { now });
      const kindTag = r.recurring ? "регулярное" : "разовое";
      const statusTag = !r.enabled
        ? "на паузе"
        : r.nextFireAt > now
          ? `через ${formatWaitDuration(Math.ceil((r.nextFireAt - now) / 1000))}`
          : "скоро";
      return `${r.id} (${kindTag}, ${sched}, ${statusTag}: ${r.payload.label || r.payload.prompt})`;
    });
    return `[Запланированные события этого диалога: ${parts.join("; ")}. Управление: amadeus.list_events, amadeus.create_event, amadeus.update_event, amadeus.delete_event.]`;
  }

  function resume() {
    if (stopped) return;
    const now = clock();
    const rows = selectAllStmt.all();
    const loaded = [];
    for (const row of rows) {
      if (events.has(row.id)) continue;
      const schedule = safeJsonParse(row.schedule_json, {});
      const payload = safeJsonParse(row.payload_json, {});
      const record = {
        id: String(row.id),
        sessionKey: String(row.session_key),
        owner: String(row.owner),
        recurring: Boolean(row.recurring),
        enabled: Boolean(row.enabled),
        schedule,
        payload,
        createdAt: Number(row.created_at || now),
        updatedAt: Number(row.updated_at || now),
        nextFireAt: Number(row.next_fire_at || 0),
        lastFiredAt: Number(row.last_fired_at || 0),
        timerHandle: null,
        firing: false,
      };
      if (!db.getSession(record.sessionKey, record.owner)) {
        try { deleteStmt.run(record.id); } catch {}
        continue;
      }
      events.set(record.id, record);
      loaded.push(record);
    }

    for (const record of loaded) {
      if (!events.has(record.id) || !record.enabled) continue;
      if (record.payload.ready) {
        if (!paused) tryFire(record);
        continue;
      }
      if (record.nextFireAt <= now) {
        if (record.recurring) {
          const missedBy = now - record.nextFireAt;
          if (record.nextFireAt > 0 && missedBy <= RECURRING_MISSED_GRACE_MS) {
            record.payload.ready = true;
            persistRecord(record);
            if (!paused) tryFire(record);
          } else {
            record.nextFireAt = computeNextFireAt(record.schedule, now);
            record.updatedAt = now;
            persistRecord(record);
            if (!paused) armEvent(record);
          }
        } else {
          record.payload.ready = true;
          persistRecord(record);
          if (!paused) tryFire(record);
        }
      } else {
        if (!paused) armEvent(record);
      }
    }
  }

  function pause() {
    if (paused) return;
    paused = true;
    for (const r of events.values()) clearTimerHandle(r);
  }

  function unpause() {
    if (!paused || stopped) return;
    paused = false;
    const now = clock();
    for (const r of [...events.values()]) {
      if (!r.enabled) continue;
      if (r.payload.ready) {
        tryFire(r);
      } else if (r.nextFireAt <= now) {
        if (r.recurring && now - r.nextFireAt > RECURRING_MISSED_GRACE_MS) {
          r.nextFireAt = computeNextFireAt(r.schedule, now);
          r.updatedAt = now;
          persistRecord(r);
          armEvent(r);
        } else {
          r.payload.ready = true;
          persistRecord(r);
          tryFire(r);
        }
      } else {
        armEvent(r);
      }
    }
  }

  function stop() {
    stopped = true;
    for (const r of events.values()) clearTimerHandle(r);
  }

  return {
    createEvent,
    updateEvent,
    deleteEvent,
    list,
    rememberOwnerTimezone,
    getOwnerTimezone,
    formatActiveHint,
    onTurnFinished,
    onSessionDeleted,
    resume,
    pause,
    unpause,
    stop,
    count: () => events.size,
  };
}
