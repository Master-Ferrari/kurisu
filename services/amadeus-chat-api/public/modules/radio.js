export const DATAMOSH_STREAM_URL = 'https://radio.datamosh.ru/listen/datamosh_radio/radio.mp3';
export const DATAMOSH_NOWPLAYING_URL = 'https://radio.datamosh.ru/api/nowplaying/1';
export const DATAMOSH_RADIO_VOLUME = 0.6;

// 6-dot Braille column bitmasks (dots 1..6 only -> always 3-row geometry, never sets 0x40/0x80)
const LEFT_BAR_BITS = [0x00, 0x04, 0x06, 0x07];
const RIGHT_BAR_BITS = [0x00, 0x20, 0x30, 0x38];
const SPECTRUM_BANDS = [
  { start: 0, end: 2, gain: 0.88 },
  { start: 3, end: 6, gain: 1.0 },
  { start: 7, end: 14, gain: 1.18 },
  { start: 15, end: 30, gain: 1.38 },
];

export function formatBrailleHistogram(bars) {
  const clamp = (v) => Math.max(0, Math.min(3, Math.round(Number(v) || 0)));
  const b0 = clamp(bars?.[0]);
  const b1 = clamp(bars?.[1]);
  const b2 = clamp(bars?.[2]);
  const b3 = clamp(bars?.[3]);
  const c1 = String.fromCharCode(0x2800 | LEFT_BAR_BITS[b0] | RIGHT_BAR_BITS[b1]);
  const c2 = String.fromCharCode(0x2800 | LEFT_BAR_BITS[b2] | RIGHT_BAR_BITS[b3]);
  return c1 + c2;
}

export function createAudioHistogram() {
  let peakRef = 110;
  let lastSignalAt = 0;
  let startedAt = 0;

  function sample(freqData, now = Date.now()) {
    if (!startedAt) startedAt = now;
    let rawBars = null;
    if (freqData && freqData.length >= 16) {
      const vals = [0, 0, 0, 0];
      let frameMax = 0;
      for (let bi = 0; bi < SPECTRUM_BANDS.length; bi++) {
        const band = SPECTRUM_BANDS[bi];
        const hi = Math.min(freqData.length - 1, band.end);
        let sum = 0;
        let maxV = 0;
        let count = 0;
        for (let k = band.start; k <= hi; k++) {
          const v = freqData[k];
          sum += v;
          if (v > maxV) maxV = v;
          count++;
        }
        const blended = count ? (sum / count) * 0.65 + maxV * 0.35 : 0;
        const scaled = blended * band.gain;
        vals[bi] = scaled;
        if (scaled > frameMax) frameMax = scaled;
      }
      if (frameMax > 4) {
        lastSignalAt = now;
        peakRef = Math.max(48, peakRef * 0.985, frameMax);
        rawBars = vals.map((v) => {
          const norm = v / peakRef;
          if (norm < 0.12) return 0;
          if (norm < 0.42) return 1;
          if (norm < 0.72) return 2;
          return 3;
        });
      }
    }

    if (rawBars) return formatBrailleHistogram(rawBars);

    // If real FFT signal was seen recently, settle cleanly during brief silence
    if (lastSignalAt && now - lastSignalAt < 1800) {
      return formatBrailleHistogram([0, 0, 0, 0]);
    }
    // Gentle organic fallback when MediaElementSource isn't available (e.g. iOS Safari / non-CORS proxy)
    if (now - startedAt < 400) {
      return formatBrailleHistogram([1, 1, 1, 1]);
    }
    const t = now * 0.0048;
    const wave = [
      Math.round(1 + (Math.sin(t * 1.15) * 0.5 + 0.5) * 2),
      Math.round(1 + (Math.sin(t * 1.63 + 1.2) * 0.5 + 0.5) * 2),
      Math.round(1 + (Math.sin(t * 1.41 + 2.5) * 0.5 + 0.5) * 2),
      Math.round(1 + (Math.sin(t * 1.92 + 3.7) * 0.5 + 0.5) * 2),
    ];
    return formatBrailleHistogram(wave);
  }

  function reset() {
    peakRef = 110;
    lastSignalAt = 0;
    startedAt = 0;
  }

  return { sample, reset };
}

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
  let audioCors = true;
  let audioCtx = null;
  let mediaSource = null;
  let analyser = null;
  let freqData = null;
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

  async function attachAnalyserIfRunning(el) {
    if (!audioCors || !el || analyser) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }
      if (audioCtx.state !== 'running') return;
      if (el !== audio || !audioCors || analyser) return;
      mediaSource = audioCtx.createMediaElementSource(el);
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.65;
      mediaSource.connect(analyser);
      analyser.connect(audioCtx.destination);
      freqData = new Uint8Array(analyser.frequencyBinCount);
    } catch {}
  }

  function ensureAudio(useCors = audioCors) {
    if (audio && audioCors === useCors) return audio;
    if (audio) {
      try {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {}
      audio = null;
      mediaSource = null;
      analyser = null;
      freqData = null;
    }
    audioCors = useCors;
    const el = new Audio();
    el.preload = 'none';
    if (useCors) el.crossOrigin = 'anonymous';
    try {
      el.volume = DATAMOSH_RADIO_VOLUME;
    } catch {}
    el.addEventListener('playing', () => {
      if (el !== audio || !active) return;
      loading = false;
      playing = true;
      updateMediaSession();
      void attachAnalyserIfRunning(el);
      emitState();
    });
    el.addEventListener('pause', () => {
      if (el !== audio) return;
      if (playing) {
        playing = false;
        emitState();
      }
    });
    el.addEventListener('waiting', () => {
      if (el !== audio || !active) return;
      loading = true;
      emitState();
    });
    el.addEventListener('error', () => {
      if (el !== audio || !active) return;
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

    const tryPlay = async (useCors) => {
      const el = ensureAudio(useCors);
      if (!el.src || el.src !== DATAMOSH_STREAM_URL || el.error) {
        el.src = DATAMOSH_STREAM_URL;
      }
      try {
        el.volume = DATAMOSH_RADIO_VOLUME;
      } catch {}
      if (audioCtx && audioCtx.state === 'suspended') {
        await audioCtx.resume().catch(() => {});
      }
      await el.play();
      if (!active || sid !== sessionId) return false;
      await attachAnalyserIfRunning(el);
      return true;
    };

    try {
      let ok;
      try {
        ok = await tryPlay(audioCors);
      } catch (firstErr) {
        if (audioCors && firstErr?.name !== 'NotAllowedError' && active && sid === sessionId) {
          ok = await tryPlay(false);
        } else {
          throw firstErr;
        }
      }
      if (!ok || !active || sid !== sessionId) return false;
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

  function getFrequencyData() {
    if (!playing || !analyser || !freqData || !audioCtx || audioCtx.state !== 'running') return null;
    analyser.getByteFrequencyData(freqData);
    return freqData;
  }

  return {
    start,
    stop,
    refreshTrack: () => {
      if (active) void fetchNowPlaying(sessionId);
    },
    ensureVisualizer: () => {
      if (active && audio && audioCors) void attachAnalyserIfRunning(audio);
    },
    getFrequencyData,
    isActive: () => active,
    isPlaying: () => playing,
    isLoading: () => loading,
    getTrack: () => trackInfo.text,
  };
}
