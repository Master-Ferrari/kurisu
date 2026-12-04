// Split at a natural pause, keeping every word and both halves of Unicode characters.
export function speechChunks(text) {
  const parts = [];
  let rest = text.trim();
  while (rest.length > 1600) {
    const head = rest.slice(0, 1600);
    const breaks = [...head.matchAll(/[.!?…](?:\s+)|\n+/gu)];
    let cut = breaks.at(-1)?.index;
    if (cut !== undefined) cut += breaks.at(-1)[0].length;
    if (!cut || cut < 600) cut = head.lastIndexOf(" ") + 1 || head.length;
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

export function createSpeechPlayer(draw, showNotice) {
  let current = null;

  function stop() {
    if (!current) return;
    const session = current;
    current = null;
    session.controller.abort();
    session.context.close().catch(() => {});
    draw();
  }

  async function loadClip(session, index) {
    const response = await fetch('/app/api/tts', {
      method: 'POST', credentials: 'same-origin', signal: session.controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: session.parts[index] }),
    });
    if (!response.ok) {
      const info = await response.json().catch(() => ({}));
      throw new Error(info.error || 'озвучка недоступна');
    }
    return session.context.decodeAudioData(await response.arrayBuffer());
  }

  async function playClip(session, index, offset = 0) {
    const version = ++session.version;
    if (session.source) {
      session.source.onended = null;
      session.source.stop();
      session.source = null;
    }
    session.index = index;
    session.offset = offset;
    try {
      session.clips[index] ??= loadClip(session, index);
      const clip = await session.clips[index];
      if (current !== session || session.version !== version) return;
      session.durations[index] = clip.duration;
      const source = session.context.createBufferSource();
      source.buffer = clip;
      source.connect(session.context.destination);
      session.source = source;
      session.startedAt = session.context.currentTime - offset;
      source.onended = () => {
        if (current !== session || session.version !== version) return;
        session.source = null;
        if (index + 1 < session.parts.length) playClip(session, index + 1);
        else stop();
      };
      source.start(0, offset);
      draw();
    } catch (err) {
      if (current !== session || session.version !== version) return;
      stop();
      showNotice('ошибка озвучки: ' + err.message);
    }
  }

  async function start(key, text) {
    stop();
    let session;
    try {
      const context = new (window.AudioContext || window.webkitAudioContext)();
      session = { key, context, controller: new AbortController(), parts: speechChunks(text), clips: [], version: 0 };
      current = session;
      session.paused = false;
      session.index = 0;
      session.offset = 0;
      session.durations = [];
      const ready = context.resume();
      draw();
      await ready;
      if (current === session) await playClip(session, 0);
    } catch {
      if (current === session) stop();
      showNotice('не удалось включить звук');
    }
  }

  async function togglePause() {
    const session = current;
    if (!session) return;
    session.paused = !session.paused;
    draw();
    try {
      if (session.paused) await session.context.suspend();
      else await session.context.resume();
    } catch {
      if (current === session) {
        stop();
        showNotice('не удалось переключить воспроизведение');
      }
    }
  }

  function rewind() {
    const session = current;
    if (!session) return;
    let index = session.index;
    let offset = (session.source ? session.context.currentTime - session.startedAt : session.offset) - 5;
    while (offset < 0 && index > 0) {
      index--;
      offset += session.durations[index];
    }
    playClip(session, index, Math.max(0, offset));
  }

  return { start, stop, togglePause, rewind,
    get key() { return current?.key; },
    get paused() { return Boolean(current?.paused); },
  };
}
