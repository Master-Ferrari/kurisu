export function createEventBus({ ringSize = 500, pingIntervalMs = 20_000 } = {}) {
  /** @type {Map<string, Set<import('node:http').ServerResponse>>} */
  const subscribers = new Map();
  /** @type {Map<string, { nextSeq: number, ring: Array<{ seq: number, event: string, json: string }> }>} */
  const ownerStreams = new Map();

  function getStream(owner) {
    const key = String(owner || "");
    let st = ownerStreams.get(key);
    if (!st) {
      st = { nextSeq: 1, ring: [] };
      ownerStreams.set(key, st);
    }
    return st;
  }

  function formatFrame(seq, event, json) {
    return `id: ${seq}\nevent: ${event}\ndata: ${json}\n\n`;
  }

  function broadcast(owner, event, payload) {
    const key = String(owner || "");
    if (!key) return 0;
    const st = getStream(key);
    const seq = st.nextSeq++;
    const enriched =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? { ...payload, seq }
        : payload;
    const json = JSON.stringify(enriched);
    st.ring.push({ seq, event, json });
    if (st.ring.length > ringSize) {
      st.ring.splice(0, st.ring.length - ringSize);
    }

    const subs = subscribers.get(key);
    if (subs && subs.size > 0) {
      const frame = formatFrame(seq, event, json);
      for (const res of subs) {
        try {
          res.write(frame);
        } catch {
          subs.delete(res);
        }
      }
    }
    return seq;
  }

  function broadcastAll(event, payload) {
    let count = 0;
    for (const owner of subscribers.keys()) {
      broadcast(owner, event, payload);
      count++;
    }
    return count;
  }

  function attachClient(owner, req, res, { afterSeq = 0 } = {}) {
    const key = String(owner || "");
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const st = getStream(key);
    const lastEventIdHeader = req.headers["last-event-id"];
    const resumeFrom = Number(afterSeq || lastEventIdHeader || 0);

    res.write(`: connected seq=${st.nextSeq - 1}\n\n`);

    if (Number.isFinite(resumeFrom) && resumeFrom > 0) {
      const oldest = st.ring[0]?.seq ?? st.nextSeq;
      if (resumeFrom < oldest - 1) {
        // Gap exceeded ring buffer — instruct client to refresh sessions & history
        const resyncSeq = st.nextSeq - 1;
        res.write(
          formatFrame(
            resyncSeq,
            "sessions",
            JSON.stringify({ action: "resync", seq: resyncSeq })
          )
        );
      } else {
        for (const item of st.ring) {
          if (item.seq > resumeFrom) {
            res.write(formatFrame(item.seq, item.event, item.json));
          }
        }
      }
    }

    let subs = subscribers.get(key);
    if (!subs) {
      subs = new Set();
      subscribers.set(key, subs);
    }
    subs.add(res);

    const pingTimer = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        cleanup();
      }
    }, pingIntervalMs);
    if (typeof pingTimer.unref === "function") pingTimer.unref();

    let cleaned = false;
    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      clearInterval(pingTimer);
      const set = subscribers.get(key);
      if (set) {
        set.delete(res);
        if (set.size === 0) subscribers.delete(key);
      }
    }

    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);

    return cleanup;
  }

  function currentSeq(owner) {
    const st = ownerStreams.get(String(owner || ""));
    return st ? st.nextSeq - 1 : 0;
  }

  return {
    broadcast,
    broadcastAll,
    attachClient,
    currentSeq,
  };
}
