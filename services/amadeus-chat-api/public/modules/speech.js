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

  function playAt(session, position) {
    if (session.source) {
      session.source.onended = null;
      session.source.stop();
      session.source = null;
    }
    session.position = position;
    const clip = session.clips.find(clip => position < clip.end);
    if (!clip) {
      if (session.clips.length === session.parts.length) stop();
      else draw();
      return;
    }
    const source = session.context.createBufferSource();
    source.buffer = clip.buffer;
    source.connect(session.context.destination);
    session.source = source;
    session.zero = session.context.currentTime - position;
    session.clipEnd = clip.end;
    source.onended = () => {
      if (current !== session || session.source !== source) return;
      session.source = null;
      playAt(session, clip.end);
    };
    source.start(0, position - clip.start);
    draw();
  }

  function elapsed() {
    if (!current?.source) return current?.position || 0;
    return Math.min(current.clipEnd, Math.max(0, current.context.currentTime - current.zero));
  }

  async function start(key, text) {
    stop();
    let session;
    try {
      const context = new (window.AudioContext || window.webkitAudioContext)();
      session = { key, context, controller: new AbortController(), parts: speechChunks(text),
        clips: [], bufferedDuration: 0, position: 0, paused: false };
      current = session;
      const ready = context.resume();
      draw();
      await ready;
      if (current !== session) return;
      if (!session.parts.length) return stop();
      session.timer = setInterval(() => { if (session.source && !session.paused) draw(); }, 1000);
      for (let index = 0; current === session && index < session.parts.length; index++) {
        const buffer = await loadClip(session, index);
        if (current !== session) return;
        const start = session.bufferedDuration;
        session.bufferedDuration += buffer.duration;
        session.clips.push({ buffer, start, end: session.bufferedDuration });
        if (!session.source) playAt(session, session.position);
        else if (session.clips.length === session.parts.length) draw();
      }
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
    if (session?.clips.length) playAt(session, Math.max(0, elapsed() + seconds));
  }

  return { start, stop, togglePause, seekBy,
    get processing() { return Boolean(current && !current.clips.length); },
    get duration() {
      return current && current.clips.length === current.parts.length ? current.bufferedDuration : null;
    },
    get elapsed() { return elapsed(); },
    get key() { return current?.key; },
    get paused() { return Boolean(current?.paused); },
  };
}
