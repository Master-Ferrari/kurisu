// Locating the recipient cannot create a remote prompt. Once routing begins,
// a lost reply is ambiguous and must never open a second approval dialog.
export async function deliverPcApproval(request, renew, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const deadline = Date.now() + 80000;
  async function call(action, body) {
    try {
      return await request(action, body);
    } catch (err) {
      if (err.status !== 401 || !renew) throw err;
      try { await renew(); } catch { throw err; }
      return request(action, body);
    }
  }
  let remoteOnly = false;
  try {
    const result = await call('locate', {});
    if (result?.decision === 'once') return { decision: 'once' };
    if (result?.local === true) return result.sessionKey ? { local: true, sessionKey: result.sessionKey } : { local: true };
    if (result?.local !== false) return { local: true, onceOnly: true };
    remoteOnly = true;
  } catch (err) {
    if (err.status && err.status < 500 && err.status !== 404) return { decision: 'unavailable' };
    // Older relays support route but not locate. Preserve remote delivery there.
    if (err.status !== 404) return { local: true, onceOnly: true };
  }
  try {
    let result;
    if (remoteOnly) {
      let action = 'dispatch';
      while (Date.now() < deadline) {
        try {
          result = await call(action, {});
          if (!result?.pending) break;
          action = 'status';
        } catch (err) {
          if (err.status && err.status < 500) throw err;
        }
        await wait(1000);
      }
    } else {
      result = await call('route', {});
    }
    if (result?.local === true && (!remoteOnly || result.onceOnly === true)) return result;
    if (result?.decision === 'once') return { decision: 'once' };
    if (result?.decision === 'deny') {
      return { decision: result.reason === 'expired' ? 'expired' : result.reason ? 'unavailable' : 'deny' };
    }
  } catch (err) {
    if (!remoteOnly && err.status === 404) return { local: true, onceOnly: true };
  }
  return { decision: 'unavailable' };
}
