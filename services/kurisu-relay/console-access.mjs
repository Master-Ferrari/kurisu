import { randomBytes } from 'node:crypto';

// One-time permits bound to (owner, device, target) so only an app-cookie
// authenticated user at the relay can open a desktop console session.
export function consoleAccess(clock) {
  const permits = new Map();
  return {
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
