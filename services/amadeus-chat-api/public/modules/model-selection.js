export function modelsForEngine(models, engine) {
  return (models || []).filter(m => {
    const id = String(m?.id || '');
    const isAgy = m.engine === 'agy' || m.provider === 'agy' || id.startsWith('agy/');
    const isClaude = m.engine === 'claude' || m.provider === 'anthropic' || id.startsWith('claude/') || id.startsWith('anthropic/');
    if (engine === 'agy') return isAgy;
    if (engine === 'claude') return isClaude;
    return !isAgy && !isClaude;
  });
}

// Callers supply the engine's access-filtered catalog.
export function preferredModelId(engine, models) {
  const id = engine === 'agy' ? 'agy/gemini-4-neon' : engine === 'claude' ? 'claude/claude-opus-5-6' : 'openai/gpt-6.3-astra';
  const short = id.split('/').pop();
  return models.find(m => m.id === id || m.id === short || m.shortId === short)?.id
    || models.find(m => m.isDefault)?.id || models[0]?.id || id;
}

export function selectedEffort(options, level) {
  if (!options?.length) return level || 'medium';
  return options.includes(level) ? level : options.includes('medium') ? 'medium' : options[0];
}

export function modelPicker(models, engine, form, draw) {
  const catalog = modelsForEngine(models, engine);
  const chosen = form.model && catalog.find(m => m.id === form.model || m.shortId === form.model);
  const saved = String(form.model || '');
  const savedEngine = /^agy[/:]/.test(saved) ? 'agy' : /^(?:claude|anthropic)\//.test(saved) ? 'claude' : 'codex';
  const pending = !catalog.length && saved && savedEngine === engine ? saved : '';
  const effectiveModel = chosen?.id || pending || preferredModelId(engine, catalog);
  const model = catalog.find(m => m.id === effectiveModel);
  const choices = model?.thinkingOptions?.length ? model.thinkingOptions
    : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
  const curThink = selectedEffort(choices, form.thinkingLevel);
  const modelOptions = catalog.map(m => ({
    text: (m.id === effectiveModel ? '● ' : '  ') + m.id.split('/').pop(),
    onActivate: () => {
      form.model = m.id;
      form.thinkingLevel = selectedEffort(m.thinkingOptions, curThink);
      draw();
    },
  }));
  const thinkOptions = choices.map(level => ({
    text: (level === curThink ? '● ' : '  ') + level,
    onActivate: () => {
      form.thinkingLevel = level;
      draw();
    },
  }));
  const modelName = effectiveModel.split('/').pop().replace(/^agy:/i, '');
  return { effectiveModel, modelName, curThink, modelOptions, thinkOptions };
}
