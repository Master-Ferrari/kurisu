import crypto from "node:crypto";

// Pending messages are separate from searchable chat history. Each ticket owns
// one place in the engine FIFO and can only be reassigned within its own chat.
export function createQueuedTurns({ db, reserve, start, describe, describeReason = null, notify, onActivity = null, onIdle = null, onCancel = null }) {
  const sql = db.rawDb;
  const waiting = new Map();
  const insert = sql.prepare("INSERT INTO queued_turns(id, session_key, payload, created_at) VALUES (?, ?, ?, ?)");
  const remove = sql.prepare("DELETE FROM queued_turns WHERE id = ?");
  const move = sql.prepare("UPDATE queued_turns SET position = ? WHERE id = ?");
  let stopped = false;
  let paused = false;

  function pendingCount() {
    let count = 0;
    for (const r of waiting.values()) {
      if (!r.error) count += 1;
    }
    return count;
  }

  function pendingCountWhere(predicate) {
    if (typeof predicate !== "function") return pendingCount();
    let count = 0;
    for (const r of waiting.values()) {
      if (!r.error && predicate(r.request, r.item)) count += 1;
    }
    return count;
  }

  function notifyIdleIfEmpty() {
    if (pendingCount() === 0) {
      try { onIdle?.(); } catch {}
    }
  }

  function transaction(fn) {
    sql.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      sql.exec("COMMIT");
      return result;
    } catch (err) {
      sql.exec("ROLLBACK");
      throw err;
    }
  }

  function records(key, owner) {
    return [...waiting.values()].filter(r => r.request.sessionKey === key && r.request.owner === String(owner))
      .sort((a, b) => a.position - b.position);
  }

  function list(key, owner) {
    let visibleIdx = 0;
    let pendingIdx = 0;
    return records(key, owner).map(r => {
      let reason = "";
      if (!r.error) {
        const isHidden = Boolean(r.item?.isWaitWakeup);
        if (typeof describeReason === "function") {
          reason = String(
            describeReason(r.request, {
              index: isHidden ? pendingIdx : visibleIdx,
              rawIndex: pendingIdx,
              item: r.item,
              hasTicket: Boolean(r.ticket),
            }) || ""
          );
        }
        pendingIdx += 1;
        if (!isHidden) visibleIdx += 1;
      }
      return { ...r.item, error: r.error, ...(reason ? { reason } : {}) };
    });
  }

  function notifyAll(filter = null) {
    const seen = new Set();
    for (const r of waiting.values()) {
      if (typeof filter === "function" && !filter(r.request, r.item)) continue;
      const key = `${r.request.owner}\0${r.request.sessionKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try { notify(r.request); } catch {}
    }
  }

  function getPending(key, owner) {
    return records(key, owner)
      .filter(r => !r.error)
      .map(r => ({ id: r.item.id, completionPromise: r.completion.promise }));
  }

  function register(row, request) {
    const record = {
      request, position: Number(row.position), error: row.error || "",
      item: { ...describe(request), id: row.id, createdAt: row.created_at },
      completion: Promise.withResolvers(), ticket: null,
    };
    waiting.set(row.id, record);
    return record;
  }

  function findByClientMessageId(key, owner, clientMessageId) {
    const cid = String(clientMessageId || "").trim();
    if (!cid) return null;
    for (const r of waiting.values()) {
      if (
        r.request.sessionKey === key &&
        r.request.owner === String(owner) &&
        String(r.request.clientMessageId || "").trim() === cid
      ) {
        return r;
      }
    }
    return null;
  }

  function schedule(record) {
    if (stopped || paused || record.ticket) return;
    const ticket = { record, controller: new AbortController() };
    record.ticket = ticket;

    const claimAndStart = (reservation) => {
      const r = ticket.record;
      const { id } = r.item;
      if (stopped || paused || ticket.controller.signal.aborted || waiting.get(id) !== r || r.ticket !== ticket) {
        return null;
      }
      // Claim the pending item and create both history entries in one commit.
      const started = transaction(() => {
        if (!remove.run(id).changes) return null;
        return start(r.request, reservation, id);
      });
      waiting.delete(id);
      r.ticket = null;
      notify(r.request);
      const done = started?.completionPromise || null;
      r.completion.resolve(done);
      return done;
    };

    const handleScheduleError = (err) => {
      const r = ticket.record;
      if (stopped || paused || ticket.controller.signal.aborted || waiting.get(r.item.id) !== r || r.ticket !== ticket) {
        if (r.ticket === ticket) r.ticket = null;
        return;
      }
      r.ticket = null;
      r.error = err.message || "не удалось запустить ход";
      sql.prepare("UPDATE queued_turns SET error = ? WHERE id = ?").run(r.error, r.item.id);
      r.completion.resolve({ status: "error", text: `⚠️ ${r.error}`, errorMessage: r.error, queuedError: true });
      notify(r.request);
      notifyIdleIfEmpty();
    };

    reserve(record.request, ticket.controller, claimAndStart).catch(handleScheduleError);
  }

  function enqueue(request) {
    if (request.clientMessageId) {
      const existing = findByClientMessageId(request.sessionKey, request.owner, request.clientMessageId);
      if (existing) {
        return {
          queued: true,
          runId: existing.item.id,
          engine: existing.request.engine || "agy",
          completionPromise: existing.completion.promise,
          deduped: true,
        };
      }
    }
    const id = "run_" + crypto.randomBytes(8).toString("hex");
    const createdAt = Date.now();
    const item = transaction(() => {
      const { lastInsertRowid } = insert.run(id, request.sessionKey, JSON.stringify(request), createdAt);
      return register({ id, created_at: createdAt, position: lastInsertRowid }, request);
    });
    if (!paused) {
      try { onActivity?.(); } catch {}
      schedule(item);
    }
    notify(request);
    return {
      queued: true,
      runId: id,
      engine: request.engine || "agy",
      completionPromise: item.completion.promise,
    };
  }

  function change(key, owner, id, action) {
    const r = waiting.get(id);
    if (!r || r.request.sessionKey !== key || r.request.owner !== String(owner)) return false;
    if (action === "cancel") {
      if (!remove.run(id).changes) return false;
      waiting.delete(id);
      r.ticket?.controller.abort();
      r.completion.resolve({ status: "aborted", text: "_(отменено в очереди)_", cancelledInQueue: true });
      try { onCancel?.(r.request); } catch {}
      notify(r.request);
      notifyIdleIfEmpty();
      return true;
    } else if (action === "send") {
      if (r.error) {
        const row = sql.prepare("UPDATE queued_turns SET error = '', position = (SELECT MAX(position)+1 FROM queued_turns) WHERE id = ? RETURNING position").get(id);
        r.position = row.position;
        r.error = "";
        if (!paused) {
          try { onActivity?.(); } catch {}
          schedule(r);
        }
      }
      const before = records(key, owner).filter(other => other.position < r.position && other.ticket);
      if (before.length) {
        const ordered = [...before, r];
        const promoted = [r, ...before];
        const places = ordered.map(({ position, ticket }) => ({ position, ticket }));
        transaction(() => {
          for (const item of ordered) move.run(-item.position, item.item.id);
          promoted.forEach((item, i) => move.run(places[i].position, item.item.id));
        });
        promoted.forEach((item, i) => {
          Object.assign(item, places[i]);
          item.ticket.record = item;
        });
      }
    } else return false;
    notify(r.request);
    return true;
  }

  function pause() {
    if (paused) return;
    paused = true;
    for (const r of waiting.values()) {
      if (r.ticket) {
        const t = r.ticket;
        r.ticket = null;
        t.controller.abort();
      }
    }
  }

  function unpause() {
    if (!paused || stopped) return;
    paused = false;
    const ordered = [...waiting.values()].sort((a, b) => a.position - b.position);
    for (const r of ordered) {
      if (!r.error && !r.ticket) schedule(r);
    }
  }

  function resume() {
    for (const row of sql.prepare("SELECT * FROM queued_turns ORDER BY position").all()) {
      if (waiting.has(row.id)) continue;
      const r = register(row, JSON.parse(row.payload));
      if (!r.error && !paused) schedule(r);
    }
  }

  function discard(key, owner) {
    for (const r of records(key, owner)) change(key, owner, r.item.id, "cancel");
  }

  return {
    enqueue,
    list,
    getPending,
    change,
    discard,
    resume,
    pause,
    unpause,
    notifyAll,
    isPaused: () => paused,
    count: () => waiting.size,
    pendingCount,
    pendingCountWhere,
    findByClientMessageId,
    stop() { stopped = true; },
  };
}
