export function createRateLimiter({ maxEntries = 10_000, clock = Date.now } = {}) {
  /** @type {Map<string, number[]>} */
  const buckets = new Map();

  function pruneKey(key, windowMs, now) {
    const prev = buckets.get(key);
    if (!prev || !prev.length) {
      if (prev) buckets.delete(key);
      return [];
    }
    const cutoff = now - windowMs;
    let firstValid = 0;
    while (firstValid < prev.length && prev[firstValid] <= cutoff) {
      firstValid++;
    }
    if (firstValid >= prev.length) {
      buckets.delete(key);
      return [];
    }
    return firstValid > 0 ? prev.slice(firstValid) : prev;
  }

  function setLru(key, hits) {
    if (buckets.has(key)) buckets.delete(key);
    while (buckets.size >= maxEntries) {
      const oldest = buckets.keys().next().value;
      if (oldest === undefined) break;
      buckets.delete(oldest);
    }
    buckets.set(key, hits);
  }

  function consume(rawKey, { limit = 10, windowMs = 60_000 } = {}) {
    const key = String(rawKey || "anon");
    const now = clock();
    const hits = pruneKey(key, windowMs, now);
    if (hits.length >= limit) {
      setLru(key, hits);
      const retryAfterSec = Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSec,
      };
    }
    hits.push(now);
    setLru(key, hits);
    return {
      allowed: true,
      remaining: Math.max(0, limit - hits.length),
      retryAfterSec: 0,
    };
  }

  function peek(rawKey, { limit = 10, windowMs = 60_000 } = {}) {
    const key = String(rawKey || "anon");
    const now = clock();
    const hits = pruneKey(key, windowMs, now);
    if (hits.length) setLru(key, hits);
    const allowed = hits.length < limit;
    return {
      allowed,
      remaining: Math.max(0, limit - hits.length),
      retryAfterSec: allowed ? 0 : Math.max(1, Math.ceil((hits[0] + windowMs - now) / 1000)),
    };
  }

  function reset(rawKey) {
    buckets.delete(String(rawKey || "anon"));
  }

  function clear() {
    buckets.clear();
  }

  return { consume, peek, reset, clear, size: () => buckets.size };
}

export function getClientIp(req) {
  const proxiedIp = req?.headers?.["x-amadeus-client-ip"];
  if (typeof proxiedIp === "string" && proxiedIp.trim()) {
    return proxiedIp.trim().toLowerCase();
  }
  let addr = String(req?.socket?.remoteAddress || "").trim().toLowerCase();
  if (addr.startsWith("::ffff:")) addr = addr.slice("::ffff:".length);
  return addr || "unknown";
}
