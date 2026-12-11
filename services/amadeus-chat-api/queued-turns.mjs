import crypto from "node:crypto";

// Pending messages are separate from searchable chat history. Each ticket owns
// one place in the engine FIFO and can only be reassigned within its own chat.
export function createQueuedTurns({ db, engine, start, describe, notify }) {
  const sql = db.rawDb;
  const waiting = new Map();
  const insert = sql.prepare("INSERT INTO queued_turns(id, session_key, payload, created_at) VALUES (?, ?, ?, ?)");
  const remove = sql.prepare("DELETE FROM queued_turns WHERE id = ?");
  const move = sql.prepare("UPDATE queued_turns SET position = ? WHERE id = ?");
  let stopped = false;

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
    return records(key, owner).map(r => ({ ...r.item, error: r.error }));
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

  function schedule(record) {
    const ticket = { record, controller: new AbortController() };
    record.ticket = ticket;
    engine.reserveTurn(ticket.controller, reservation => {
      const r = ticket.record;
      const { id } = r.item;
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
    }, record.request.sessionKey).catch(err => {
      const r = ticket.record;
      if (stopped || waiting.get(r.item.id) !== r || r.ticket !== ticket) return;
      r.ticket = null;
      r.error = err.message || "не удалось запустить ход";
      sql.prepare("UPDATE queued_turns SET error = ? WHERE id = ?").run(r.error, r.item.id);
      r.completion.resolve({ status: "error", text: `⚠️ ${r.error}`, errorMessage: r.error, queuedError: true });
      notify(r.request);
    });
  }

  function enqueue(request) {
    const id = "run_" + crypto.randomBytes(8).toString("hex");
    const createdAt = Date.now();
    const item = transaction(() => {
      const { lastInsertRowid } = insert.run(id, request.sessionKey, JSON.stringify(request), createdAt);
      return register({ id, created_at: createdAt, position: lastInsertRowid }, request);
    });
    schedule(item);
    notify(request);
    return { queued: true, runId: id, engine: "agy", completionPromise: item.completion.promise };
  }

  function change(key, owner, id, action) {
    const r = waiting.get(id);
    if (!r || r.request.sessionKey !== key || r.request.owner !== String(owner)) return false;
    if (action === "cancel") {
      if (!remove.run(id).changes) return false;
      waiting.delete(id);
      r.ticket?.controller.abort();
      r.completion.resolve({ status: "aborted", text: "_(отменено в очереди)_", cancelledInQueue: true });
    } else if (action === "send") {
      if (r.error) {
        const row = sql.prepare("UPDATE queued_turns SET error = '', position = (SELECT MAX(position)+1 FROM queued_turns) WHERE id = ? RETURNING position").get(id);
        r.position = row.position;
        r.error = "";
        schedule(r);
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

  function resume() {
    for (const row of sql.prepare("SELECT * FROM queued_turns ORDER BY position").all()) {
      const r = register(row, JSON.parse(row.payload));
      if (!r.error) schedule(r);
    }
  }

  function discard(key, owner) {
    for (const r of records(key, owner)) change(key, owner, r.item.id, "cancel");
  }

  return { enqueue, list, getPending, change, discard, resume, stop() { stopped = true; } };
}
