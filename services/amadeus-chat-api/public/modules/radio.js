export const DATAMOSH_STREAM_URL = 'https://radio.datamosh.ru/listen/datamosh_radio/radio.mp3';
export const DATAMOSH_NOWPLAYING_URL = 'https://radio.datamosh.ru/api/nowplaying/1';
export const DATAMOSH_RADIO_VOLUME = 0.6;

function cleanMeta(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

export function extractDatamoshNowPlaying(payload) {
  const np = payload?.now_playing;
  const song = np?.song;
  if (!song || typeof song !== 'object') {
    return { artist: '', title: '', album: '', art: '', text: '', remainingSec: null };
  }
  const artist = cleanMeta(song.artist);
  const title = cleanMeta(song.title);
  const album = cleanMeta(song.album);
  const artRaw = cleanMeta(song.art);
  const art = /^https?:\/\//i.test(artRaw) ? artRaw : '';
  const fallback = cleanMeta(song.text);
  const text = artist && title ? `${artist} - ${title}` : title || artist || fallback;
  const rem = Number(np?.remaining);
  const remainingSec = Number.isFinite(rem) && rem >= 0 ? rem : null;
  return { artist, title, album, art, text, remainingSec };
}

export function createDatamoshRadio({ onStateChange = null, onTrackChange = null } = {}) {
  let audio = null;
  let active = false;
  let playing = false;
  let loading = false;
  let sessionId = 0;
  let pollTimer = null;
  let pollAbort = null;
  let trackInfo = { artist: '', title: '', album: '', art: '', text: '', remainingSec: null };

  function emitState() {
    onStateChange?.({ active, playing, loading });
  }

  function updateMediaSession() {
    try {
      if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
      if (!active || !trackInfo.text) return;
      navigator.mediaSession.metadata = new MediaMetadata({
        title: trackInfo.title || trackInfo.text,
        artist: trackInfo.artist || 'DATAMOSH RADIO',
        album: trackInfo.album || 'DATAMOSH RADIO',
        ...(trackInfo.art ? { artwork: [{ src: trackInfo.art }] } : {}),
      });
    } catch {}
  }

  function ensureAudio() {
    if (audio) return audio;
    const el = new Audio();
    el.preload = 'none';
    try {
      el.volume = DATAMOSH_RADIO_VOLUME;
    } catch {}
    el.addEventListener('playing', () => {
      if (!active) return;
      loading = false;
      playing = true;
      updateMediaSession();
      emitState();
    });
    el.addEventListener('pause', () => {
      if (playing) {
        playing = false;
        emitState();
      }
    });
    el.addEventListener('waiting', () => {
      if (!active) return;
      loading = true;
      emitState();
    });
    el.addEventListener('error', () => {
      if (!active) return;
      loading = false;
      playing = false;
      emitState();
    });
    audio = el;
    return el;
  }

  function clearPoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (pollAbort) {
      try {
        pollAbort.abort();
      } catch {}
      pollAbort = null;
    }
  }

  function scheduleNextPoll(delayMs, sid) {
    if (!active || sid !== sessionId) return;
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!active || sid !== sessionId) return;
      if (typeof document !== 'undefined' && document.hidden) {
        scheduleNextPoll(10000, sid);
        return;
      }
      void fetchNowPlaying(sid);
    }, delayMs);
  }

  async function fetchNowPlaying(sid = sessionId) {
    if (!active || sid !== sessionId) return;
    if (pollAbort) {
      try {
        pollAbort.abort();
      } catch {}
    }
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    pollAbort = ctrl;
    let nextMs = 10000;
    try {
      const res = await fetch(DATAMOSH_NOWPLAYING_URL, {
        signal: ctrl?.signal,
      });
      if (!active || sid !== sessionId) return;
      if (res.ok) {
        const data = await res.json();
        if (!active || sid !== sessionId) return;
        const parsed = extractDatamoshNowPlaying(data);
        if (parsed.remainingSec !== null) {
          nextMs = Math.max(5000, Math.min(15000, (parsed.remainingSec + 2) * 1000));
        }
        trackInfo = parsed;
        updateMediaSession();
        onTrackChange?.(parsed.text, parsed);
      }
    } catch {
      nextMs = 12000;
    } finally {
      if (pollAbort === ctrl) pollAbort = null;
      if (active && sid === sessionId) {
        scheduleNextPoll(nextMs, sid);
      }
    }
  }

  function onVisibilityChange() {
    if (active && typeof document !== 'undefined' && !document.hidden) {
      void fetchNowPlaying(sessionId);
    }
  }

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  async function start() {
    const sid = ++sessionId;
    active = true;
    loading = true;
    emitState();
    void fetchNowPlaying(sid);

    const el = ensureAudio();
    try {
      if (!el.src || el.src !== DATAMOSH_STREAM_URL || el.error) {
        el.src = DATAMOSH_STREAM_URL;
      }
      try {
        el.volume = DATAMOSH_RADIO_VOLUME;
      } catch {}
      await el.play();
      if (!active || sid !== sessionId) return false;
      loading = false;
      playing = true;
      updateMediaSession();
      emitState();
      return true;
    } catch (err) {
      if (sid === sessionId) {
        active = false;
        loading = false;
        playing = false;
        trackInfo = { artist: '', title: '', album: '', art: '', text: '', remainingSec: null };
        clearPoll();
        emitState();
      }
      throw err;
    }
  }

  function stop() {
    sessionId++;
    active = false;
    loading = false;
    playing = false;
    trackInfo = { artist: '', title: '', album: '', art: '', text: '', remainingSec: null };
    clearPoll();
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {}
    }
    emitState();
  }

  return {
    start,
    stop,
    refreshTrack: () => {
      if (active) void fetchNowPlaying(sessionId);
    },
    isActive: () => active,
    isPlaying: () => playing,
    isLoading: () => loading,
    getTrack: () => trackInfo.text,
  };
}
