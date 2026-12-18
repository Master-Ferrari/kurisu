import crypto from "node:crypto";

export const MAX_WAITS_PER_SESSION = 16;
export const MAX_TIMER_SECONDS = 7 * 24 * 3600;
const WAKEUP_CHAR_BUDGET = 18_000;

function safeJsonParse(raw, fallback) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function formatWaitDuration(secRaw) {
  const sec = Math.max(0, Math.round(Number(secRaw) || 0));
  if (sec < 60) return `${sec}с`;
  const m = Math.floor(sec / 60);
  const remS = sec % 60;
  if (m < 60) return remS ? `${m}м ${String(remS).padStart(2, "0")}с` : `${m}м`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  if (h < 24) return remM ? `${h}ч ${String(remM).padStart(2, "0")}м` : `${h}ч`;
  const d = Math.floor(h / 24);
  const remH = h % 24;
  return remH ? `${d}д ${String(remH).padStart(2, "0")}ч` : `${d}д`;
}

function normalizeLabel(raw, maxLen = 80) {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function createChatWaits({
  db,
  isSessionBusy,
  hasActiveRun,
  getSessionLiveStatus = null,
  startWakeupTurn,
  notify,
  clock = () => Date.now(),
}) {
  const sql = db.rawDb;
  const insertStmt = sql.prepare(
    "INSERT INTO chat_waits(id, session_key, owner, kind, payload_json, created_at, fire_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  const updatePayloadStmt = sql.prepare(
    "UPDATE chat_waits SET payload_json = ?, fire_at = ? WHERE id = ?"
  );
  const deleteStmt = sql.prepare("DELETE FROM chat_waits WHERE id = ?");
  const selectAllStmt = sql.prepare("SELECT * FROM chat_waits ORDER BY created_at ASC");

  /** @type {Map<string, object>} id -> live record */
  const waits = new Map();
  let stopped = false;
  let paused = false;

  function persistPayload(record) {
    try {
      updatePayloadStmt.run(JSON.stringify(record.payload), Number(record.fireAt || 0), record.id);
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
    for (const r of waits.values()) {
      if (r.sessionKey === sk && r.owner === own) out.push(r);
    }
    out.sort((a, b) => a.createdAt - b.createdAt);
    return out;
  }

  function isEffectivelyBusy(sessionKey, owner) {
    return Boolean(isSessionBusy(sessionKey, owner) || hasPending(sessionKey, owner));
  }

  function describeTargetLiveStatus(t, owner) {
    if (t.done) {
      if (t.status === "deleted") return "удалён";
      if (t.status === "aborted") return "остановлен";
      if (t.status === "error") return "ошибка";
      return "готово";
    }
    const runStatus = String(getSessionLiveStatus?.(t.sessionKey, owner) || "").trim();
    if (runStatus) return runStatus;
    const nested = recordsForSession(t.sessionKey, owner);
    if (nested.length) {
      const first = nested[0];
      if (first.kind === "timer") {
        const lbl = String(first.payload.label || first.payload.prompt || "").trim();
        return lbl ? `таймер · ${lbl}` : "ожидает таймер";
      }
      const names = (first.payload.targets || [])
        .filter((x) => !x.done)
        .map((x) => x.title || "диалог")
        .slice(0, 2);
      return names.length ? `ожидает: ${names.join(", ")}` : "ожидает ответ…";
    }
    if (isSessionBusy(t.sessionKey, owner)) return "в очереди…";
    return "думает…";
  }

  function notifyWatchersOf(targetSessionKey, owner) {
    const sk = String(targetSessionKey || "");
    const own = String(owner || "");
    if (!sk || !own) return;
    const notified = new Set();
    for (const r of waits.values()) {
      if (r.kind !== "chats" || r.owner !== own || notified.has(r.sessionKey)) continue;
      if ((r.payload.targets || []).some((t) => t.sessionKey === sk && !t.done)) {
        notified.add(r.sessionKey);
        notifySession(r.owner, r.sessionKey);
      }
    }
  }

  function serializeWait(record) {
    if (record.kind === "timer") {
      return {
        id: record.id,
        kind: "timer",
        createdAt: record.createdAt,
        fireAt: record.fireAt,
        delaySeconds: Number(record.payload.delaySeconds || 0),
        label: String(record.payload.label || ""),
        prompt: String(record.payload.prompt || ""),
      };
    }
    const targets = Array.isArray(record.payload.targets) ? record.payload.targets : [];
    return {
      id: record.id,
      kind: "chats",
      mode: record.payload.mode === "any" ? "any" : "all",
      reason: String(record.payload.reason || ""),
      createdAt: record.createdAt,
      targets: targets.map((t) => ({
        ref: String(t.ref || ""),
        messageRef: String(t.messageRef || t.ref || ""),
        sessionKey: String(t.sessionKey || ""),
        title: String(t.title || "диалог"),
        done: Boolean(t.done),
        status: String(t.status || ""),
        liveStatus: describeTargetLiveStatus(t, record.owner),
      })),
    };
  }

  function list(sessionKey, owner) {
    return recordsForSession(sessionKey, owner).map(serializeWait);
  }

  function hasPending(sessionKey, owner) {
    return recordsForSession(sessionKey, owner).length > 0;
  }

  function countBySessionForOwner(owner) {
    const own = String(owner || "");
    const map = new Map();
    for (const r of waits.values()) {
      if (r.owner !== own) continue;
      map.set(r.sessionKey, (map.get(r.sessionKey) || 0) + 1);
    }
    return map;
  }

  function notifySession(owner, sessionKey) {
    try {
      notify?.(String(owner), String(sessionKey), list(sessionKey, owner));
    } catch {}
  }

  function hasCycle(callerKey, targetKeys = []) {
    const start = String(callerKey || "");
    if (!start) return false;
    const targets = Array.isArray(targetKeys) ? targetKeys.map(String).filter(Boolean) : [];
    if (targets.includes(start)) return true;

    const adj = new Map();
    for (const r of waits.values()) {
      if (r.kind !== "chats") continue;
      let set = adj.get(r.sessionKey);
      if (!set) {
        set = new Set();
        adj.set(r.sessionKey, set);
      }
      for (const t of r.payload.targets || []) {
        if (t?.sessionKey && !t.done) set.add(String(t.sessionKey));
      }
    }

    const visited = new Set();
    const stack = [...targets];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === start) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const next = adj.get(cur);
      if (next) {
        for (const n of next) {
          if (!visited.has(n)) stack.push(n);
        }
      }
    }
    return false;
  }

  function isChatsConditionMet(record) {
    const targets = Array.isArray(record.payload.targets) ? record.payload.targets : [];
    if (!targets.length) return true;
    if (record.payload.mode === "any") {
      return targets.some((t) => Boolean(t.done));
    }
    return targets.every((t) => Boolean(t.done));
  }

  function readTargetOutcome(owner, callerKey, target, charBudget) {
    const fresh = db.getSession(target.sessionKey, owner);
    if (target.status === "deleted" || !fresh) {
      return {
        ref: target.ref,
        title: target.title || "диалог",
        status: "deleted",
        text: "",
        error: "Целевой диалог был удалён во время ожидания.",
      };
    }

    const title = fresh.title || target.title || "диалог";
    const ref = fresh.chatRef || target.ref;

    if (!target.done) {
      return {
        ref,
        title,
        status: "running",
        text: "",
        error: "",
      };
    }

    const cursor = db.getAgentReadCursor(owner, callerKey, ref);
    const allMsgs = db.getAgentMessagesForSession(fresh.key);
    const msgs = allMsgs.filter((m) => m.cursorVal > cursor);
    const lastCur = allMsgs.length ? allMsgs[allMsgs.length - 1].cursorVal : 0;
    if (lastCur > cursor) {
      db.setAgentReadCursor(owner, callerKey, ref, lastCur);
    }

    const assistantMsgs = msgs.filter((m) => m.role === "assistant");
    const lastAssistant = assistantMsgs.length ? assistantMsgs[assistantMsgs.length - 1] : null;
    let rawText = lastAssistant ? String(lastAssistant.text || "").trim() : String(target.replyText || "").trim();
    const status = String(lastAssistant?.status || target.status || "complete");
    const error = String(target.errorMessage || "").trim();

    if (rawText.length > charBudget) {
      rawText =
        rawText.slice(0, Math.max(200, charBudget)).trimEnd() +
        `\n… [обрезано, полный ответ доступен через read_chat(${ref})]`;
    }

    return {
      ref,
      title,
      status,
      text: rawText,
      error,
    };
  }

  function buildWakeupPrompt(record) {
    if (record.kind === "timer") {
      const delayStr = formatWaitDuration(record.payload.delaySeconds || 0);
      const task = String(record.payload.prompt || record.payload.label || "Таймер сработал.").trim();
      return [
        `[Событие Amadeus: сработал таймер ${record.id}]`,
        `Задержка: ${delayStr}`,
        `Задача таймера: ${task}`,
        "",
        "[Выполни запланированное действие и ответь пользователю, если требуется.]",
      ].join("\n");
    }

    const targets = Array.isArray(record.payload.targets) ? record.payload.targets : [];
    const perTargetBudget = Math.max(800, Math.floor(WAKEUP_CHAR_BUDGET / Math.max(1, targets.length)));
    const mode = record.payload.mode === "any" ? "any" : "all";
    const reason = String(record.payload.reason || "").trim();
    const headerParts = [`режим: ${mode}`];
    if (reason) headerParts.push(`цель: ${reason}`);

    const sections = [
      `[Событие Amadeus: завершено ожидание чатов ${record.id} (${headerParts.join(" · ")})]`,
    ];

    let stillRunningCount = 0;
    targets.forEach((t, idx) => {
      const outcome = readTargetOutcome(record.owner, record.sessionKey, t, perTargetBudget);
      if (outcome.status === "running") stillRunningCount += 1;
      const heading = `${idx + 1}. «${outcome.title}» (${outcome.ref}) — статус: ${outcome.status}`;
      const body = outcome.error
        ? `Ошибка: ${outcome.error}`
        : outcome.status === "running"
          ? "(ещё выполняется)"
          : outcome.text || "(пустой ответ)";
      sections.push("", heading, body);
    });

    sections.push(
      "",
      stillRunningCount > 0
        ? `[Часть чатов завершилась (${targets.length - stillRunningCount}/${targets.length}), остальные ещё работают. Продолжи задачу или подпишись на оставшиеся через wait_for_chat.]`
        : "[Все ожидаемые чаты завершены. Продолжи задачу и ответь пользователю.]"
    );
    return sections.join("\n");
  }

  function armTimer(record) {
    clearTimerHandle(record);
    if (stopped || paused || record.kind !== "timer" || record.payload.ready) return;
    const delayMs = Math.max(0, Number(record.fireAt || 0) - clock());
    record.timerHandle = setTimeout(() => {
      record.timerHandle = null;
      if (stopped || paused || !waits.has(record.id)) return;
      record.payload.ready = true;
      persistPayload(record);
      tryFire(record);
    }, delayMs);
    record.timerHandle.unref?.();
  }

  function tryFire(record) {
    if (!record || stopped || paused || record.firing) return false;
    if (!waits.has(record.id)) return false;

    const callerSess = db.getSession(record.sessionKey, record.owner);
    if (!callerSess) {
      removeRecord(record, false);
      return false;
    }

    if (hasActiveRun(record.sessionKey)) {
      if (!record.payload.ready) {
        record.payload.ready = true;
        persistPayload(record);
      }
      return false;
    }

    record.firing = true;
    clearTimerHandle(record);
    const wakeupPrompt = buildWakeupPrompt(record);
    const label =
      record.kind === "timer"
        ? String(record.payload.label || record.payload.prompt || "таймер").slice(0, 80)
        : `ответы из чатов (${(record.payload.targets || []).length})`;

    removeRecord(record, true);

    try {
      startWakeupTurn({
        sessionKey: record.sessionKey,
        owner: record.owner,
        text: wakeupPrompt,
        skipUserMessage: true,
        origin: {
          source: "wait",
          kind: record.kind,
          waitId: record.id,
          label,
        },
        agentHopDepth: Number(record.payload.agentHopDepth || 0),
        agentChain: Array.isArray(record.payload.agentChain) && record.payload.agentChain.length
          ? record.payload.agentChain
          : [record.sessionKey],
        clientId: String(record.payload.clientId || ""),
        mcpApprovalClient: String(record.payload.mcpApprovalClient || ""),
      });
      return true;
    } catch {
      return false;
    }
  }

  function removeRecord(record, shouldNotify = true) {
    clearTimerHandle(record);
    waits.delete(record.id);
    try {
      deleteStmt.run(record.id);
    } catch {}
    if (shouldNotify) {
      notifySession(record.owner, record.sessionKey);
    }
  }

  function registerChatsWait({
    owner,
    callerKey,
    targets,
    mode = "all",
    reason = "",
    agentHopDepth = 0,
    agentChain = [],
    clientId = "",
    mcpApprovalClient = "",
  }) {
    const own = String(owner || "");
    const sk = String(callerKey || "");
    const cleanMode = mode === "any" ? "any" : "all";
    const cleanReason = normalizeLabel(reason, 120);
    const cleanTargets = (Array.isArray(targets) ? targets : []).map((t) => ({
      ref: String(t.ref || ""),
      messageRef: String(t.messageRef || t.ref || ""),
      sessionKey: String(t.sessionKey || ""),
      title: String(t.title || "диалог"),
      done: Boolean(t.done),
      status: String(t.status || ""),
      replyText: String(t.replyText || ""),
      errorMessage: String(t.errorMessage || ""),
    }));

    if (!sk || !cleanTargets.length) {
      return { ok: false, error: "Не указаны целевые диалоги для ожидания." };
    }

    if (hasCycle(sk, cleanTargets.map((t) => t.sessionKey))) {
      return {
        ok: false,
        error: "Ожидание заблокировано: обнаружен цикл взаимного ожидания между диалогами.",
      };
    }

    const sortedSig = `${cleanMode}:${cleanTargets.map((t) => t.sessionKey).sort().join(",")}`;
    const existingList = recordsForSession(sk, own);
    const dup = existingList.find((r) => {
      if (r.kind !== "chats") return false;
      const sig = `${r.payload.mode === "any" ? "any" : "all"}:${(r.payload.targets || [])
        .map((t) => t.sessionKey)
        .sort()
        .join(",")}`;
      return sig === sortedSig;
    });
    if (dup) {
      return { ok: true, wait: serializeWait(dup), deduplicated: true };
    }

    if (existingList.length >= MAX_WAITS_PER_SESSION) {
      return {
        ok: false,
        error: `Достигнут лимит активных ожиданий в диалоге (максимум ${MAX_WAITS_PER_SESSION}). Отмени лишние через cancel_wait.`,
      };
    }

    const id = `wait_${crypto.randomBytes(6).toString("hex")}`;
    const createdAt = clock();
    const payload = {
      mode: cleanMode,
      reason: cleanReason,
      targets: cleanTargets,
      ready: false,
      agentHopDepth: Math.max(0, Number(agentHopDepth) || 0),
      agentChain: Array.isArray(agentChain) ? [...agentChain] : [sk],
      clientId: String(clientId || ""),
      mcpApprovalClient: String(mcpApprovalClient || ""),
    };
    const record = {
      id,
      sessionKey: sk,
      owner: own,
      kind: "chats",
      payload,
      createdAt,
      fireAt: 0,
      timerHandle: null,
      firing: false,
    };

    insertStmt.run(id, sk, own, "chats", JSON.stringify(payload), createdAt, 0);
    waits.set(id, record);
    notifySession(own, sk);
    notifyWatchersOf(sk, own);

    if (isChatsConditionMet(record)) {
      record.payload.ready = true;
      persistPayload(record);
      tryFire(record);
    }

    return { ok: true, wait: serializeWait(record) };
  }

  function registerTimer({
    owner,
    callerKey,
    delaySeconds,
    fireAt = 0,
    prompt = "",
    label = "",
    clientId = "",
    mcpApprovalClient = "",
  }) {
    const own = String(owner || "");
    const sk = String(callerKey || "");
    const now = clock();
    let targetFireAt = Number(fireAt) || 0;
    let cleanDelay = Number(delaySeconds) || 0;

    if (targetFireAt > 0) {
      cleanDelay = Math.max(1, Math.round((targetFireAt - now) / 1000));
    } else {
      cleanDelay = Math.round(cleanDelay);
      targetFireAt = now + cleanDelay * 1000;
    }

    if (!Number.isFinite(cleanDelay) || cleanDelay < 1 || cleanDelay > MAX_TIMER_SECONDS) {
      return {
        ok: false,
        error: `Задержка таймера должна быть от 1 секунды до ${MAX_TIMER_SECONDS} секунд (7 дней).`,
      };
    }

    const cleanPrompt = String(prompt || "").trim().slice(0, 2000);
    if (!cleanPrompt) {
      return { ok: false, error: "Укажи текст задачи (prompt), с которым таймер должен разбудить диалог." };
    }
    const cleanLabel = normalizeLabel(label || cleanPrompt, 80);

    const existingList = recordsForSession(sk, own);
    if (existingList.length >= MAX_WAITS_PER_SESSION) {
      return {
        ok: false,
        error: `Достигнут лимит активных ожиданий в диалоге (максимум ${MAX_WAITS_PER_SESSION}). Отмени лишние через cancel_wait.`,
      };
    }

    const id = `wait_${crypto.randomBytes(6).toString("hex")}`;
    const payload = {
      delaySeconds: cleanDelay,
      fireAt: targetFireAt,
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
      kind: "timer",
      payload,
      createdAt: now,
      fireAt: targetFireAt,
      timerHandle: null,
      firing: false,
    };

    insertStmt.run(id, sk, own, "timer", JSON.stringify(payload), now, targetFireAt);
    waits.set(id, record);
    armTimer(record);
    notifySession(own, sk);
    notifyWatchersOf(sk, own);

    return { ok: true, wait: serializeWait(record) };
  }

  function cancel(sessionKey, owner, { waitId = "", all = false } = {}) {
    const sk = String(sessionKey || "");
    const own = String(owner || "");
    const listForSess = recordsForSession(sk, own);
    if (all) {
      for (const r of listForSess) removeRecord(r, false);
      if (listForSess.length) {
        notifySession(own, sk);
        if (!isEffectivelyBusy(sk, own)) {
          onTurnFinished(sk, own, { status: "complete" });
        } else {
          notifyWatchersOf(sk, own);
        }
      }
      return { ok: true, cancelled: listForSess.length };
    }
    const targetId = String(waitId || "").trim();
    if (!targetId) {
      return { ok: false, error: "Укажи waitId или передай all: true." };
    }
    const match = listForSess.find((r) => r.id === targetId);
    if (!match) {
      return { ok: false, error: "Ожидание не найдено или уже завершено." };
    }
    removeRecord(match, true);
    if (!isEffectivelyBusy(sk, own)) {
      onTurnFinished(sk, own, { status: "complete" });
    } else {
      notifyWatchersOf(sk, own);
    }
    return { ok: true, cancelled: 1, waitId: targetId };
  }

  function onTurnFinished(sessionKey, owner, { status = "complete", result = null } = {}) {
    if (stopped) return;
    const sk = String(sessionKey || "");
    const own = String(owner || "");

    // 1. If this session itself has ready waits queued up while it was finishing a turn, fire the oldest one first.
    const ownWaits = recordsForSession(sk, own);
    for (const record of ownWaits) {
      if (record.payload.ready && !record.firing) {
        if (tryFire(record)) break;
      }
    }

    // 2. Update any parent waits watching this session ONLY if this session has no active run,
    // no queued turns, AND no active nested waits of its own.
    const stillBusy = isEffectivelyBusy(sk, own);
    if (stillBusy) {
      notifyWatchersOf(sk, own);
      return;
    }

    const freshTarget = db.getSession(sk, own);
    for (const record of [...waits.values()]) {
      if (record.kind !== "chats" || record.owner !== own) continue;
      let touched = false;
      for (const t of record.payload.targets || []) {
        if (t.sessionKey !== sk || t.done) continue;
        t.done = true;
        t.status = String(status || "complete");
        if (freshTarget?.title) t.title = freshTarget.title;
        if (result && typeof result.text === "string" && result.text.trim()) {
          t.replyText = result.text.trim().slice(0, 8000);
        }
        if (result?.errorMessage) {
          t.errorMessage = String(result.errorMessage).slice(0, 1000);
        }
        touched = true;
      }
      if (!touched) continue;
      if (isChatsConditionMet(record)) {
        record.payload.ready = true;
        persistPayload(record);
        if (!tryFire(record)) {
          notifySession(record.owner, record.sessionKey);
        }
      } else {
        persistPayload(record);
        notifySession(record.owner, record.sessionKey);
      }
    }
  }

  function onSessionDeleted(sessionKey, owner) {
    const sk = String(sessionKey || "");
    const own = String(owner || "");

    // Remove waits belonging to the deleted session
    for (const r of recordsForSession(sk, own)) {
      removeRecord(r, false);
    }

    // Notify any parent sessions waiting on the deleted session
    for (const record of [...waits.values()]) {
      if (record.kind !== "chats" || record.owner !== own) continue;
      let touched = false;
      for (const t of record.payload.targets || []) {
        if (t.sessionKey !== sk || t.done) continue;
        t.done = true;
        t.status = "deleted";
        t.errorMessage = "Целевой диалог был удалён во время ожидания.";
        touched = true;
      }
      if (!touched) continue;
      if (isChatsConditionMet(record)) {
        record.payload.ready = true;
        persistPayload(record);
        if (!tryFire(record)) {
          notifySession(record.owner, record.sessionKey);
        }
      } else {
        persistPayload(record);
        notifySession(record.owner, record.sessionKey);
      }
    }
  }

  function formatActiveHint(sessionKey, owner) {
    const active = recordsForSession(sessionKey, owner);
    if (!active.length) return "";
    const now = clock();
    const parts = active.map((r) => {
      if (r.kind === "timer") {
        const remSec = Math.max(0, Math.ceil((Number(r.fireAt || 0) - now) / 1000));
        const remText = remSec > 0 ? `через ${formatWaitDuration(remSec)}` : "скоро";
        return `${r.id} (таймер ${remText}: ${r.payload.label || r.payload.prompt})`;
      }
      const targets = r.payload.targets || [];
      const doneCount = targets.filter((t) => t.done).length;
      const names = targets.map((t) => `«${t.title}»`).join(", ");
      return `${r.id} (чаты ${doneCount}/${targets.length}: ${names})`;
    });
    return `[Активные фоновые ожидания этого диалога: ${parts.join("; ")}. Отменить можно через amadeus.cancel_wait.]`;
  }

  function resume() {
    if (stopped) return;
    const now = clock();
    const rows = selectAllStmt.all();
    const loaded = [];
    for (const row of rows) {
      if (waits.has(row.id)) continue;
      const payload = safeJsonParse(row.payload_json, {});
      const record = {
        id: String(row.id),
        sessionKey: String(row.session_key),
        owner: String(row.owner),
        kind: row.kind === "timer" ? "timer" : "chats",
        payload,
        createdAt: Number(row.created_at || now),
        fireAt: Number(row.fire_at || payload.fireAt || 0),
        timerHandle: null,
        firing: false,
      };
      if (!db.getSession(record.sessionKey, record.owner)) {
        try { deleteStmt.run(record.id); } catch {}
        continue;
      }
      waits.set(record.id, record);
      loaded.push(record);
    }

    for (const record of loaded) {
      if (!waits.has(record.id)) continue;
      if (record.kind === "timer") {
        if (record.payload.ready || record.fireAt <= now) {
          record.payload.ready = true;
          persistPayload(record);
          if (!paused) tryFire(record);
        } else {
          armTimer(record);
        }
      } else {
        let changed = false;
        for (const t of record.payload.targets || []) {
          if (t.done) continue;
          const targetSess = db.getSession(t.sessionKey, record.owner);
          if (!targetSess) {
            t.done = true;
            t.status = "deleted";
            t.errorMessage = "Целевой диалог был удалён во время ожидания.";
            changed = true;
          } else if (!isEffectivelyBusy(t.sessionKey, record.owner)) {
            t.done = true;
            t.status = "complete";
            t.title = targetSess.title || t.title;
            changed = true;
          }
        }
        if (isChatsConditionMet(record)) {
          record.payload.ready = true;
          changed = true;
        }
        if (changed) persistPayload(record);
        if (record.payload.ready && !paused) {
          tryFire(record);
        }
      }
    }
  }

  function pause() {
    if (paused) return;
    paused = true;
    for (const r of waits.values()) clearTimerHandle(r);
  }

  function unpause() {
    if (!paused || stopped) return;
    paused = false;
    const now = clock();
    for (const r of [...waits.values()]) {
      if (r.kind === "timer") {
        if (r.payload.ready || r.fireAt <= now) {
          r.payload.ready = true;
          persistPayload(r);
          tryFire(r);
        } else {
          armTimer(r);
        }
      } else if (r.payload.ready) {
        tryFire(r);
      }
    }
  }

  function stop() {
    stopped = true;
    for (const r of waits.values()) clearTimerHandle(r);
  }

  return {
    registerChatsWait,
    registerTimer,
    cancel,
    list,
    hasPending,
    countBySessionForOwner,
    hasCycle,
    formatActiveHint,
    onTurnFinished,
    onSessionDeleted,
    resume,
    pause,
    unpause,
    stop,
    count: () => waits.size,
  };
}
