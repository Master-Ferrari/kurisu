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
    clearInterval(session.timer);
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

  function playClip(session, index, offset = 0) {
    if (session.source) {
      session.source.onended = null;
      session.source.stop();
    }
    const clip = session.clips[index];
    const source = session.context.createBufferSource();
    source.buffer = clip.buffer;
    source.connect(session.context.destination);
    session.source = source;
    session.zero = session.context.currentTime - clip.start - offset;
    source.onended = () => {
      if (current !== session || session.source !== source) return;
      session.source = null;
      if (index + 1 < session.clips.length) playClip(session, index + 1);
      else stop();
    };
    source.start(0, offset);
    draw();
  }

  function elapsed() {
    if (!current?.source) return 0;
    return Math.min(current.duration, Math.max(0, current.context.currentTime - current.zero));
  }

  async function start(key, text) {
    stop();
    let session;
    try {
      const context = new (window.AudioContext || window.webkitAudioContext)();
      session = { key, context, controller: new AbortController(), parts: speechChunks(text),
        clips: [], duration: 0, processing: true, paused: false };
      current = session;
      const ready = context.resume();
      draw();
      await ready;
      for (let index = 0; current === session && index < session.parts.length; index++) {
        const buffer = await loadClip(session, index);
        if (current !== session) return;
        session.clips.push({ buffer, start: session.duration });
        session.duration += buffer.duration;
      }
      if (current !== session) return;
      session.processing = false;
      playClip(session, 0);
      session.timer = setInterval(() => { if (!session.paused) draw(); }, 1000);
    } catch (err) {
      if (session && current !== session) return;
      stop();
      showNotice('ошибка озвучки: ' + err.message);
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

  function seekBy(seconds) {
    const session = current;
    if (!session || session.processing) return;
    const position = Math.max(0, elapsed() + seconds);
    if (position >= session.duration) return stop();
    const index = session.clips.findIndex(clip => position < clip.start + clip.buffer.duration);
    playClip(session, index, position - session.clips[index].start);
  }

  return { start, stop, togglePause, seekBy,
    get processing() { return Boolean(current?.processing); },
    get duration() { return current?.duration || 0; },
    get elapsed() { return elapsed(); },
    get key() { return current?.key; },
    get paused() { return Boolean(current?.paused); },
  };
}
