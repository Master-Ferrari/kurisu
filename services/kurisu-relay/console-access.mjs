import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// The controller credential is issued only after redemption of a Telegram-delivered login code.
// Device tokens and ordinary app cookies have separate purposes and signing domains.
export function consoleAccess(secret, clock) {
  const permits = new Map();
  const challenges = new Map();
  const maxAge = 30 * 86400;
  const sign = value => createHmac('sha256', secret).update('console-controller-v1/' + value).digest('base64url');
  return {
    start(challenge) {
      for (const [id, c] of challenges) if (c.until <= clock()) challenges.delete(id);
      challenges.set(challenge, { until: clock() + 15 * 60000, tries: 5 });
      return 'amadeus_challenge=' + challenge + '; Path=/app; HttpOnly; Secure; SameSite=Strict; Max-Age=900';
    },
    attempt(challenge) {
      const c = challenges.get(challenge);
      if (!c || c.until <= clock() || c.tries <= 0) return null;
      c.tries--;
      return challenge;
    },
    finish(challenge) { challenges.delete(challenge); },
    cookie(owner) {
      const value = [owner, Math.floor(clock() / 1000) + maxAge, randomBytes(16).toString('hex')].join('.');
      return 'amadeus_controller=' + value + '.' + sign(value) + '; Path=/app/api/console; HttpOnly; Secure; SameSite=Strict; Max-Age=' + maxAge;
    },
    trusted(owner, cookie = '') {
      const fields = /^([1-9]\d{0,18})\.(\d{9,15})\.([a-f0-9]{32})\.([\w-]{43})$/.exec(cookie);
      if (!fields || fields[1] !== owner || Number(fields[2]) <= clock() / 1000) return false;
      return timingSafeEqual(Buffer.from(fields[4]), Buffer.from(sign(fields.slice(1,4).join('.'))));
    },
    issue(owner, device, target) {
      for (const [token, p] of permits) if (p.until <= clock()) permits.delete(token);
      if ([...permits.values()].some(p => p.device === device)) throw Object.assign(new Error('подключение уже выполняется'), {status:409});
      const token = randomBytes(32).toString('hex');
      permits.set(token, { owner, device, target, until: clock() + 20000 });
      return token;
    },
    consume(token, owner, device, target) {
      const p = permits.get(token);
      if (!p || p.until <= clock() || p.owner !== owner || p.device !== device || p.target !== target) return false;
      permits.delete(token);
      return true;
    },
    discard(token) { permits.delete(token); },
  };
}
