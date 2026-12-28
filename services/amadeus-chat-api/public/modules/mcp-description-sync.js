// The first native save can open the PC tunnel. Keep only metadata pending
// until the desktop receives its binding, including across a window reload.
const key = owner => 'amadeus.mcpDescriptions.pending.' + owner;
const storage = () => (typeof localStorage !== 'undefined' ? localStorage : null);
const pending = owner => {
  const st = storage();
  if (!st || !owner) return [];
  try { return JSON.parse(st.getItem(key(owner)) || '[]'); } catch { return []; }
};
const sourceOf = state => state.pcMount?.bindingId || state.pcMount?.deviceId || '';
const syncing = new Map();

export function localDescription(state, name) {
  const source = sourceOf(state);
  const latest = pending(state.me?.owner).findLast(p => (!p.source || p.source === source) && p.name === name);
  return latest ? latest.description || '' : state.me?.mcpDescriptions?.[source + '/' + name] || '';
}

export function queueDescription(state, api, owner, name, description, previousName = '') {
  const source = state.me?.owner === owner ? sourceOf(state) : '';
  const queue = pending(owner);
  queue.push({ owner, source, name, description, previousName, remove: !description });
  storage()?.setItem(key(owner), JSON.stringify(queue));
  return syncDescriptions(state, api);
}

export function syncDescriptions(state, api) {
  const owner = state.me?.owner;
  if (!owner || !state.me.mcpDescriptions) return Promise.resolve(false);
  if (syncing.has(owner)) return syncing.get(owner);
  const flush = async () => {
    while (state.me?.owner === owner) {
      const [entry] = pending(owner);
      if (!entry) return true;
      const source = entry.source || sourceOf(state);
      if (!source) return false;
      const { mcpDescriptions } = await api('/app/api/mcp-description', {
        method: 'POST', body: JSON.stringify({ ...entry, source }),
      });
      if (state.me?.owner === owner) state.me.mcpDescriptions = mcpDescriptions;
      const queue = pending(owner);
      if (JSON.stringify(queue[0]) !== JSON.stringify(entry)) return false;
      queue.shift();
      if (queue.length) storage()?.setItem(key(owner), JSON.stringify(queue));
      else storage()?.removeItem(key(owner));
    }
    return false;
  };
  const task = flush().catch(() => false).finally(() => syncing.delete(owner));
  syncing.set(owner, task);
  return task;
}
