// A request belongs to one modal and one selection. Late replies from another
// node must never replace the values under the current header.
export async function loadNodeLimits({ state, api, draw }, force = false) {
  const modal = state.modal;
  if (modal?.kind !== 'limits') return;
  const lim = state.limits;
  const request = lim.reqId = (lim.reqId || 0) + 1;
  const current = () => state.modal === modal && lim.reqId === request;
  const restricted = Boolean(state.me?.limitsRestricted);
  const data = lim.data = { restricted };
  const sources = lim.sources = {};
  lim.loading = true;
  lim.error = '';

  if (!modal.nodes || force) {
    lim.discovering = true;
    draw();
    try {
      const { nodes } = await api('/app/api/nodes');
      if (!current()) return;
      modal.nodes = nodes;
      state.nodes = nodes;
    } catch {
      if (!current()) return;
      lim.error = 'не удалось обновить список нод';
      modal.nodes = modal.nodes || state.nodes || [];
    }
  }
  lim.discovering = false;
  const node = modal.nodes.find(n => n.id === modal.nodeId) || modal.nodes[0];
  modal.nodeId = node?.id;
  const active = ['personal'];
  if (!restricted) {
    active.push('whisper');
    for (const engine of ['codex', 'agy']) {
      const enabled = node?.engines.includes(engine) ?? false;
      data[engine] = { enabled };
      if (enabled && node.online) active.push(engine);
      else sources[engine] = 'disabled';
    }
    if (node && !node.online) lim.error = 'нода ' + (node.name || node.id) + ' недоступна';
  }
  for (const source of active) sources[source] = 'loading';
  draw();

  await Promise.all(active.map(async source => {
    const perNode = source === 'codex' || source === 'agy';
    const query = new URLSearchParams({ source });
    if (perNode) query.set('nodeId', node.id);
    if (force) query.set('refresh', '1');
    try {
      const result = await api('/app/api/limits?' + query);
      if (!current()) return;
      if (result.restricted) data.restricted = true;
      // A Core predating node-aware limits always returns nd1.
      if (perNode && !result.restricted && (result.nodeId ?? 'nd1') !== node.id) {
        throw new Error('сервер не подтвердил ноду для лимитов');
      }
      data[source] = result[source] ?? null;
      if (source === 'personal' && !result.restricted) data.tts = result.tts ?? null;
      data.updatedAt = Math.max(Number(data.updatedAt || 0), Number(result.updatedAt || Date.now()));
      sources[source] = 'done';
    } catch (err) {
      if (!current()) return;
      data[source] = { ok: false, error: err?.message || 'ошибка подключения' };
      sources[source] = 'error';
    } finally {
      if (current()) {
        lim.loading = active.some(key => sources[key] === 'loading');
        draw();
      }
    }
  }));
}
