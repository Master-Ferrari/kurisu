(() => {
  // Full Standard MIDI File (SMF 0/1) parser + GM-aware polyphonic WebAudio synth
  // for "Hacking to the Gate.mid" (all 16 channels including drums, ADSR sustain,
  // CC7/CC11 expression, CC64 sustain pedal, and pitch bend).
  let audioCtx = null;
  let analyser = null;
  let freqData = null;
  let liveGain = null;
  let bufferGain = null;
  let bufferSource = null;
  let renderedBuffer = null;
  let renderPromise = null;
  const noiseBuffers = new Map();
  let parsedTrack = null;
  let playing = false;
  let playSessionId = 0;
  let schedulerTimer = null;
  let schedulerWorker = null;
  let startTime = 0;
  let nextIdx = 0;
  let usingBufferMode = false;
  let activeNodes = new Set();

  function readVarLen(view, pos, end) {
    let val = 0;
    for (let i = 0; i < 4 && pos.i < end; i++) {
      const b = view.getUint8(pos.i++);
      val = (val << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return val;
  }

  function parseMidi(buffer) {
    const view = new DataView(buffer);
    if (view.byteLength < 14 || view.getUint32(0) !== 0x4d546864) {
      throw new Error("Not a valid MIDI file");
    }
    const headerLen = view.getUint32(4);
    const numTracks = view.getUint16(10);
    const division = view.getUint16(12);
    if (!division || division >= 0x8000) {
      throw new Error("Unsupported MIDI timebase");
    }

    let off = 8 + headerLen;
    const rawEvents = [];
    let seqOrder = 0;

    for (let t = 0; t < numTracks && off + 8 <= view.byteLength; t++) {
      if (view.getUint32(off) !== 0x4d54726b) break;
      const len = view.getUint32(off + 4);
      const end = Math.min(view.byteLength, off + 8 + len);
      const pos = { i: off + 8 };
      let tick = 0;
      let running = 0;

      while (pos.i < end) {
        tick += readVarLen(view, pos, end);
        if (pos.i >= end) break;
        let status = view.getUint8(pos.i);
        if (status < 0x80) {
          status = running;
        } else {
          pos.i++;
          running = status < 0xf0 ? status : 0;
        }

        if (status === 0xff) {
          if (pos.i >= end) break;
          const meta = view.getUint8(pos.i++);
          const mlen = readVarLen(view, pos, end);
          if (meta === 0x51 && mlen === 3 && pos.i + 3 <= end) {
            const usPerBeat =
              (view.getUint8(pos.i) << 16) |
              (view.getUint8(pos.i + 1) << 8) |
              view.getUint8(pos.i + 2);
            rawEvents.push({ tick, order: seqOrder++, kind: "tempo", usPerBeat });
          }
          pos.i = Math.min(end, pos.i + mlen);
        } else if (status === 0xf0 || status === 0xf7) {
          const slen = readVarLen(view, pos, end);
          pos.i = Math.min(end, pos.i + slen);
        } else if (status >= 0x80 && status < 0xf0) {
          const type = status & 0xf0;
          const ch = status & 0x0f;
          if (type === 0xc0) {
            if (pos.i >= end) break;
            const program = view.getUint8(pos.i++);
            rawEvents.push({ tick, order: seqOrder++, kind: "program", ch, program });
          } else if (type === 0xd0) {
            pos.i = Math.min(end, pos.i + 1);
          } else {
            if (pos.i + 2 > end) break;
            const d1 = view.getUint8(pos.i++);
            const d2 = view.getUint8(pos.i++);
            if (type === 0x90 && d2 > 0) {
              rawEvents.push({ tick, order: seqOrder++, kind: "on", ch, note: d1, vel: d2 });
            } else if (type === 0x80 || (type === 0x90 && d2 === 0)) {
              rawEvents.push({ tick, order: seqOrder++, kind: "off", ch, note: d1 });
            } else if (type === 0xb0) {
              rawEvents.push({ tick, order: seqOrder++, kind: "cc", ch, cc: d1, val: d2 });
            } else if (type === 0xe0) {
              const bend14 = ((d2 << 7) | d1) - 8192;
              rawEvents.push({ tick, order: seqOrder++, kind: "bend", ch, semitones: (bend14 / 8192) * 2 });
            }
          }
        } else {
          break;
        }
      }
      off = end;
    }

    rawEvents.sort((a, b) => a.tick - b.tick || a.order - b.order);

    const chProgram = new Int16Array(16);
    const chVol = new Float32Array(16).fill(1.0);
    const chExpr = new Float32Array(16).fill(1.0);
    const chBend = new Float32Array(16).fill(0.0);
    const chSustain = new Uint8Array(16);

    let usPerBeat = 500000;
    let lastTick = 0;
    let sec = 0;

    // Per-(ch, note) FIFO queue so overlapping same-pitch notes never overwrite each other
    const active = new Map();
    const sustained = Array.from({ length: 16 }, () => []);
    const notes = [];

    function finishNote(rec, endSec) {
      const dur = Math.max(0.045, Math.min(6.0, endSec - rec.start));
      notes.push({
        start: rec.start,
        dur,
        ch: rec.ch,
        note: rec.note,
        vel: rec.vel,
        program: rec.program,
        chGain: rec.chGain,
        bend: rec.bend,
      });
    }

    for (const ev of rawEvents) {
      sec += ((ev.tick - lastTick) * (usPerBeat / 1e6)) / division;
      lastTick = ev.tick;

      if (ev.kind === "tempo") {
        usPerBeat = Math.max(10000, ev.usPerBeat);
      } else if (ev.kind === "program") {
        chProgram[ev.ch] = ev.program;
      } else if (ev.kind === "bend") {
        chBend[ev.ch] = ev.semitones;
      } else if (ev.kind === "cc") {
        if (ev.cc === 7) chVol[ev.ch] = Math.max(0.05, ev.val / 127);
        else if (ev.cc === 11) chExpr[ev.ch] = Math.max(0.15, ev.val / 127);
        else if (ev.cc === 64) {
          const down = ev.val >= 64 ? 1 : 0;
          if (chSustain[ev.ch] && !down) {
            for (const rec of sustained[ev.ch]) finishNote(rec, sec);
            sustained[ev.ch].length = 0;
          }
          chSustain[ev.ch] = down;
        } else if (ev.cc === 121) {
          chVol[ev.ch] = 1.0;
          chExpr[ev.ch] = 1.0;
          chBend[ev.ch] = 0.0;
          chSustain[ev.ch] = 0;
        }
      } else if (ev.kind === "on") {
        const k = (ev.ch << 7) | ev.note;
        let q = active.get(k);
        if (!q) {
          q = [];
          active.set(k, q);
        }
        q.push({
          start: sec,
          ch: ev.ch,
          note: ev.note,
          vel: ev.vel,
          program: chProgram[ev.ch],
          chGain: chVol[ev.ch] * chExpr[ev.ch],
          bend: chBend[ev.ch],
        });
      } else if (ev.kind === "off") {
        const k = (ev.ch << 7) | ev.note;
        const q = active.get(k);
        if (q && q.length) {
          const rec = q.shift();
          if (chSustain[ev.ch] && ev.ch !== 9) {
            sustained[ev.ch].push(rec);
          } else {
            finishNote(rec, sec);
          }
        }
      }
    }

    // Flush any notes still held at end-of-track
    for (const q of active.values()) {
      for (const rec of q) finishNote(rec, sec + 0.2);
    }
    for (let ch = 0; ch < 16; ch++) {
      for (const rec of sustained[ch]) finishNote(rec, sec + 0.2);
    }

    notes.sort((a, b) => a.start - b.start || a.ch - b.ch || a.note - b.note);

    // Trim long leading silence so music starts immediately upon toggling on
    let trim = 0;
    if (notes.length && notes[0].start > 0.25) {
      trim = notes[0].start - 0.08;
      for (const n of notes) n.start = Math.max(0, n.start - trim);
    }

    const duration = Math.max(1, sec - trim + 0.6);
    return { notes, duration };
  }

  function midiToFreq(note, bendSemitones = 0) {
    return 440 * Math.pow(2, (note + bendSemitones - 69) / 12);
  }

  function getNoiseBuffer(ctx) {
    const sr = ctx.sampleRate;
    const cached = noiseBuffers.get(sr);
    if (cached) return cached;
    const len = Math.floor(sr * 0.5);
    const buf = ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      data[i] = Math.random() * 2 - 1;
    }
    noiseBuffers.set(sr, buf);
    return buf;
  }

  function trackNode(node, liveOnly = true) {
    if (!liveOnly) return;
    activeNodes.add(node);
    node.onended = () => activeNodes.delete(node);
  }

  function scheduleDrum(ctx, dest, n, when, liveOnly = true) {
    const vel = (n.vel / 127) * Math.max(0.35, n.chGain);
    const note = n.note;

    if (note === 35 || note === 36) {
      // Kick drum: punchy sine pitch sweep
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(140, when);
      osc.frequency.exponentialRampToValueAtTime(42, when + 0.09);
      const amp = Math.min(0.26, vel * 0.24);
      g.gain.setValueAtTime(0.0001, when);
      g.gain.linearRampToValueAtTime(amp, when + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, when + 0.14);
      osc.connect(g);
      g.connect(dest);
      trackNode(osc, liveOnly);
      osc.start(when);
      osc.stop(when + 0.15);
      return;
    }

    if (note === 37 || note === 38 || note === 39 || note === 40) {
      // Snare / rimshot: bandpass noise + short body tone
      const src = ctx.createBufferSource();
      src.buffer = getNoiseBuffer(ctx);
      const bp = ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(1850, when);
      bp.Q.setValueAtTime(0.9, when);
      const g = ctx.createGain();
      const amp = Math.min(0.16, vel * 0.15);
      g.gain.setValueAtTime(0.0001, when);
      g.gain.linearRampToValueAtTime(amp, when + 0.003);
      g.gain.exponentialRampToValueAtTime(0.0001, when + 0.13);
      src.connect(bp);
      bp.connect(g);
      g.connect(dest);
      trackNode(src, liveOnly);
      src.start(when);
      src.stop(when + 0.14);

      const body = ctx.createOscillator();
      const bg = ctx.createGain();
      body.type = "triangle";
      body.frequency.setValueAtTime(195, when);
      body.frequency.exponentialRampToValueAtTime(110, when + 0.06);
      bg.gain.setValueAtTime(amp * 0.65, when);
      bg.gain.exponentialRampToValueAtTime(0.0001, when + 0.075);
      body.connect(bg);
      bg.connect(dest);
      trackNode(body, liveOnly);
      body.start(when);
      body.stop(when + 0.08);
      return;
    }

    if (note === 41 || note === 43 || note === 45 || note === 47 || note === 48 || note === 50) {
      // Toms
      const pitchMap = { 41: 85, 43: 105, 45: 130, 47: 155, 48: 185, 50: 215 };
      const f0 = pitchMap[note] || 130;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(f0 * 1.3, when);
      osc.frequency.exponentialRampToValueAtTime(f0 * 0.72, when + 0.11);
      const amp = Math.min(0.18, vel * 0.16);
      g.gain.setValueAtTime(0.0001, when);
      g.gain.linearRampToValueAtTime(amp, when + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, when + 0.15);
      osc.connect(g);
      g.connect(dest);
      trackNode(osc, liveOnly);
      osc.start(when);
      osc.stop(when + 0.16);
      return;
    }

    // Hi-hats / Cymbals / Percussion
    const isOpen = note === 46 || note === 49 || note === 51 || note === 52 || note === 55 || note === 57 || note === 59;
    const isCrash = note === 49 || note === 52 || note === 55 || note === 57;
    const src = ctx.createBufferSource();
    src.buffer = getNoiseBuffer(ctx);
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.setValueAtTime(isCrash ? 4800 : 7200, when);
    const g = ctx.createGain();
    const amp = Math.min(0.11, vel * (isCrash ? 0.1 : 0.075));
    const decay = isCrash ? 0.28 : isOpen ? 0.15 : 0.04;
    g.gain.setValueAtTime(0.0001, when);
    g.gain.linearRampToValueAtTime(amp, when + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, when + decay);
    src.connect(hp);
    hp.connect(g);
    g.connect(dest);
    trackNode(src, liveOnly);
    src.start(when);
    src.stop(when + decay + 0.02);
  }

  function voiceProfile(program, note) {
    // General MIDI family mapping tailored to Hacking to the Gate's exact instrumentation
    if (program >= 32 && program <= 39) {
      // Synth / Electric Bass: sawtooth lowpass so bass harmonics remain crisp on all speakers
      return { wave: "sawtooth", cutoff: 1050, attack: 0.006, decay: 0.08, sustain: 0.72, release: 0.05, gain: 0.13 };
    }
    if (program >= 24 && program <= 31) {
      // Overdriven / Electric Guitar
      return { wave: "sawtooth", cutoff: 2600, attack: 0.006, decay: 0.12, sustain: 0.65, release: 0.07, gain: 0.11 };
    }
    if (program >= 80 && program <= 87) {
      // Synth Leads (Square / Saw / Bass+Lead)
      const wave = program === 80 ? "square" : "sawtooth";
      const cutoff = note < 45 ? 1100 : 4200;
      return { wave, cutoff, attack: 0.008, decay: 0.06, sustain: 0.82, release: 0.06, gain: 0.115 };
    }
    if (program >= 64 && program <= 79) {
      // Clarinet / Reed / Pipe Lead
      return { wave: "square", cutoff: 2800, attack: 0.012, decay: 0.08, sustain: 0.78, release: 0.07, gain: 0.11 };
    }
    if (program >= 16 && program <= 23) {
      // Organ
      return { wave: "square", cutoff: 2200, attack: 0.008, decay: 0.04, sustain: 0.85, release: 0.05, gain: 0.095 };
    }
    if (program >= 48 && program <= 55 || program >= 88 && program <= 95) {
      // Strings / Choir / Warm Pad
      return { wave: "sawtooth", cutoff: 1650, attack: 0.032, decay: 0.14, sustain: 0.62, release: 0.16, gain: 0.085 };
    }
    // Piano / Chromatic / Default
    return { wave: "triangle", cutoff: 3400, attack: 0.005, decay: 0.22, sustain: 0.42, release: 0.09, gain: 0.13 };
  }

  function scheduleMelodic(ctx, dest, n, when, liveOnly = true) {
    const prof = voiceProfile(n.program, n.note);
    const freq = midiToFreq(n.note, n.bend);
    // Keep sub-40Hz bass audible by nudging extreme sub-bass harmonics via filter rather than silence
    const osc = ctx.createOscillator();
    osc.type = prof.wave;
    osc.frequency.setValueAtTime(freq, when);

    const flt = ctx.createBiquadFilter();
    flt.type = "lowpass";
    flt.frequency.setValueAtTime(Math.min(10000, Math.max(prof.cutoff, freq * 2.5)), when);
    flt.Q.setValueAtTime(0.8, when);

    const g = ctx.createGain();
    const peak = Math.min(0.18, (n.vel / 127) * Math.max(0.25, n.chGain) * prof.gain);
    const sustainLevel = Math.max(0.0008, peak * prof.sustain);
    const noteEnd = when + n.dur;
    const attackEnd = Math.min(noteEnd, when + prof.attack);
    const decayEnd = Math.min(noteEnd, attackEnd + prof.decay);
    const releaseEnd = noteEnd + prof.release;

    g.gain.setValueAtTime(0.0001, when);
    g.gain.linearRampToValueAtTime(peak, attackEnd);
    if (decayEnd > attackEnd + 0.001) {
      g.gain.linearRampToValueAtTime(sustainLevel, decayEnd);
    }
    if (noteEnd > decayEnd + 0.001) {
      g.gain.setValueAtTime(sustainLevel, noteEnd);
    }
    g.gain.exponentialRampToValueAtTime(0.0001, releaseEnd);

    osc.connect(flt);
    flt.connect(g);
    g.connect(dest);
    trackNode(osc, liveOnly);
    osc.start(when);
    osc.stop(releaseEnd + 0.02);
  }

  function buildMasterChain(ctx, dest) {
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 18;
    comp.ratio.value = 6;
    comp.attack.value = 0.005;
    comp.release.value = 0.12;

    const tone = ctx.createBiquadFilter();
    tone.type = "lowpass";
    tone.frequency.value = Math.min(10500, ctx.sampleRate * 0.45);

    const master = ctx.createGain();
    master.gain.value = 0.42;

    master.connect(comp);
    comp.connect(tone);
    tone.connect(dest);
    return master;
  }

  function stopLiveScheduler() {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
    if (schedulerWorker) {
      try {
        schedulerWorker.terminate();
      } catch {}
      schedulerWorker = null;
    }
  }

  function stopLiveNodes() {
    for (const node of activeNodes) {
      try {
        node.stop();
      } catch {}
    }
    activeNodes.clear();
  }

  function stopBufferSource() {
    if (bufferSource) {
      try {
        bufferSource.stop();
      } catch {}
      try {
        bufferSource.disconnect();
      } catch {}
      bufferSource = null;
    }
    usingBufferMode = false;
  }

  function scheduleChunk() {
    if (!playing || usingBufferMode || !audioCtx || !parsedTrack || !liveGain) return;
    // Generous 4.5s lookahead survives window drag & UI pauses even before OfflineAudioContext finishes
    const lookahead = 4.5;
    const now = audioCtx.currentTime;
    let rel = now - startTime;

    if (rel >= parsedTrack.duration) {
      startTime += parsedTrack.duration;
      nextIdx = 0;
      rel = now - startTime;
    }

    const notes = parsedTrack.notes;
    while (nextIdx < notes.length && notes[nextIdx].start <= rel + lookahead) {
      const n = notes[nextIdx++];
      const scheduledAt = startTime + n.start;
      if (scheduledAt < now - 0.4) continue;
      const when = Math.max(now + 0.005, scheduledAt);
      if (n.ch === 9) {
        scheduleDrum(audioCtx, liveGain, n, when, true);
      } else {
        scheduleMelodic(audioCtx, liveGain, n, when, true);
      }
    }
  }

  function startLiveTicker() {
    stopLiveScheduler();
    const tick = () => {
      if (playing && !usingBufferMode && audioCtx && audioCtx.state === "running") {
        scheduleChunk();
      }
    };
    // Prefer a background Web Worker clock so browser tab throttling never starves the lookahead
    if (typeof Worker !== "undefined" && typeof Blob !== "undefined" && typeof URL !== "undefined") {
      try {
        const blob = new Blob(["setInterval(() => postMessage(1), 250);"], { type: "application/javascript" });
        const url = URL.createObjectURL(blob);
        const w = new Worker(url);
        URL.revokeObjectURL(url);
        w.onmessage = tick;
        w.onerror = () => {
          if (schedulerWorker === w) {
            stopLiveScheduler();
            schedulerTimer = setInterval(tick, 250);
          }
        };
        schedulerWorker = w;
        return;
      } catch {}
    }
    schedulerTimer = setInterval(tick, 250);
  }

  function startBufferPlayback(offsetSec = 0, crossfadeFromLive = false) {
    if (!playing || !audioCtx || !renderedBuffer || !parsedTrack || !bufferGain) return;
    stopBufferSource();
    const dur = parsedTrack.duration;
    const safeOffset = ((offsetSec % dur) + dur) % dur;
    const src = audioCtx.createBufferSource();
    src.buffer = renderedBuffer;
    src.loop = true;
    src.loopStart = 0;
    src.loopEnd = Math.min(renderedBuffer.duration, dur);
    src.connect(bufferGain);

    const now = audioCtx.currentTime;
    bufferGain.gain.cancelScheduledValues(now);
    if (crossfadeFromLive && liveGain) {
      const fadeDur = 0.14;
      bufferGain.gain.setValueAtTime(0.0001, now);
      bufferGain.gain.linearRampToValueAtTime(1.0, now + fadeDur);
      liveGain.gain.cancelScheduledValues(now);
      liveGain.gain.setValueAtTime(liveGain.gain.value || 0.42, now);
      liveGain.gain.linearRampToValueAtTime(0.0001, now + fadeDur);
      stopLiveScheduler();
      setTimeout(() => {
        if (usingBufferMode) stopLiveNodes();
      }, Math.ceil(fadeDur * 1000) + 60);
    } else {
      bufferGain.gain.setValueAtTime(1.0, now);
      stopLiveScheduler();
      stopLiveNodes();
    }

    usingBufferMode = true;
    bufferSource = src;
    src.start(now, safeOffset);
  }

  function ensurePreRenderedBuffer() {
    if (renderedBuffer) return Promise.resolve(renderedBuffer);
    if (renderPromise) return renderPromise;
    if (!parsedTrack) return Promise.resolve(null);
    const OfflineAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (!OfflineAC) return Promise.resolve(null);

    renderPromise = (async () => {
      try {
        const dur = parsedTrack.duration;
        const sr = dur > 180 ? 22050 : 24000;
        const length = Math.max(sr, Math.ceil((dur + 0.5) * sr));
        const offline = new OfflineAC(1, length, sr);
        const master = buildMasterChain(offline, offline.destination);
        const notes = parsedTrack.notes;
        const BATCH = 200;
        for (let i = 0; i < notes.length; i += BATCH) {
          const end = Math.min(notes.length, i + BATCH);
          for (let j = i; j < end; j++) {
            const n = notes[j];
            const when = Math.max(0.001, n.start);
            if (n.ch === 9) {
              scheduleDrum(offline, master, n, when, false);
            } else {
              scheduleMelodic(offline, master, n, when, false);
            }
          }
          // Yield to UI between batches so pre-rendering never causes a single frame drop
          await new Promise((r) => setTimeout(r, 4));
        }
        const buf = await offline.startRendering();
        renderedBuffer = buf;
        return buf;
      } catch {
        return null;
      } finally {
        renderPromise = null;
      }
    })();

    return renderPromise;
  }

  function ensureAudio() {
    if (audioCtx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    audioCtx = new AC();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    analyser.minDecibels = -75;
    analyser.maxDecibels = -10;
    analyser.smoothingTimeConstant = 0.35;
    analyser.connect(audioCtx.destination);
    freqData = new Uint8Array(analyser.frequencyBinCount);
    liveGain = buildMasterChain(audioCtx, analyser);
    bufferGain = audioCtx.createGain();
    bufferGain.gain.value = 1.0;
    bufferGain.connect(analyser);
  }

  function getFrequencyData() {
    if (!playing || !analyser || !freqData || !audioCtx || audioCtx.state !== "running") return null;
    analyser.getByteFrequencyData(freqData);
    return freqData;
  }

  async function start() {
    if (playing) {
      return unlockIfWanted();
    }
    if (!parsedTrack) {
      const res = await fetch("/app/assets/hacking-to-the-gate.mid");
      if (!res.ok) throw new Error("MIDI asset unavailable");
      parsedTrack = parseMidi(await res.arrayBuffer());
    }
    ensureAudio();
    if (audioCtx.state === "suspended") {
      await audioCtx.resume().catch(() => {});
    }
    const sid = ++playSessionId;
    playing = true;
    usingBufferMode = false;
    startTime = audioCtx.currentTime + 0.04;
    nextIdx = 0;

    if (renderedBuffer) {
      if (audioCtx.state === "running") {
        startBufferPlayback(0, false);
      }
      return audioCtx.state === "running";
    }

    // Start background off-thread OfflineAudioContext render immediately (even if suspended!)
    const preRender = ensurePreRenderedBuffer();

    if (audioCtx.state === "running") {
      liveGain.gain.cancelScheduledValues(audioCtx.currentTime);
      liveGain.gain.setValueAtTime(0.42, audioCtx.currentTime);
      scheduleChunk();
      startLiveTicker();
    }

    // Seamlessly hand off to pure native audio-thread buffer loop once ready
    preRender.then((buf) => {
      if (!buf || !playing || sid !== playSessionId || !audioCtx || audioCtx.state !== "running" || usingBufferMode) {
        return;
      }
      const elapsed = Math.max(0, audioCtx.currentTime - startTime);
      startBufferPlayback(elapsed, true);
    });

    return audioCtx.state === "running";
  }

  async function unlockIfWanted() {
    if (!playing || !audioCtx) return false;
    if (audioCtx.state === "suspended") {
      try {
        await audioCtx.resume();
      } catch {
        return false;
      }
    }
    if (audioCtx.state === "running") {
      if (usingBufferMode && bufferSource) return true;
      const sid = playSessionId;
      startTime = audioCtx.currentTime + 0.04;
      nextIdx = 0;
      if (renderedBuffer) {
        startBufferPlayback(0, false);
      } else {
        liveGain.gain.cancelScheduledValues(audioCtx.currentTime);
        liveGain.gain.setValueAtTime(0.42, audioCtx.currentTime);
        scheduleChunk();
        startLiveTicker();
        ensurePreRenderedBuffer().then((buf) => {
          if (!buf || !playing || sid !== playSessionId || !audioCtx || audioCtx.state !== "running" || usingBufferMode) {
            return;
          }
          const elapsed = Math.max(0, audioCtx.currentTime - startTime);
          startBufferPlayback(elapsed, true);
        });
      }
      return true;
    }
    return false;
  }

  function stop() {
    playing = false;
    playSessionId++;
    stopLiveScheduler();
    stopBufferSource();
    stopLiveNodes();
    if (audioCtx && audioCtx.state === "running") {
      audioCtx.suspend().catch(() => {});
    }
  }

  async function toggle() {
    if (playing) {
      stop();
      return false;
    }
    await start();
    return true;
  }

  // Dedicated lightweight WebAudio synth for UI/event MIDI sound effects (works even when BGM is off)
  let sfxCtx = null;
  let sfxGain = null;

  function ensureSfxAudio() {
    if (sfxCtx) return sfxCtx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    sfxCtx = new AC();
    sfxGain = sfxCtx.createGain();
    sfxGain.gain.value = 0.24;
    sfxGain.connect(sfxCtx.destination);
    return sfxCtx;
  }

  const SFX_PATTERNS = {
    reply: [
      { note: 76, t: 0.0, dur: 0.11, wave: "triangle", vel: 0.85 },
      { note: 83, t: 0.075, dur: 0.12, wave: "triangle", vel: 0.9 },
      { note: 88, t: 0.15, dur: 0.26, wave: "square", vel: 0.45 },
    ],
    approval: [
      { note: 81, t: 0.0, dur: 0.1, wave: "square", vel: 0.65 },
      { note: 85, t: 0.12, dur: 0.1, wave: "square", vel: 0.7 },
      { note: 81, t: 0.26, dur: 0.18, wave: "triangle", vel: 0.85 },
    ],
    question: [
      { note: 76, t: 0.0, dur: 0.09, wave: "triangle", vel: 0.85 },
      { note: 81, t: 0.09, dur: 0.09, wave: "triangle", vel: 0.9 },
      { note: 86, t: 0.18, dur: 0.22, wave: "square", vel: 0.55 },
    ],
    send: [
      { note: 72, t: 0.0, dur: 0.05, wave: "triangle", vel: 0.55 },
      { note: 79, t: 0.045, dur: 0.08, wave: "triangle", vel: 0.5 },
    ],
    error: [
      { note: 64, t: 0.0, dur: 0.11, wave: "sawtooth", vel: 0.55 },
      { note: 60, t: 0.11, dur: 0.18, wave: "sawtooth", vel: 0.5 },
    ],
    timeleap: [
      { note: 69, t: 0.0, dur: 0.07, wave: "square", vel: 0.5 },
      { note: 76, t: 0.06, dur: 0.07, wave: "square", vel: 0.55 },
      { note: 81, t: 0.12, dur: 0.08, wave: "square", vel: 0.6 },
      { note: 85, t: 0.18, dur: 0.2, wave: "triangle", vel: 0.85 },
    ],
    toggle: [
      { note: 72, t: 0.0, dur: 0.07, wave: "triangle", vel: 0.7 },
      { note: 76, t: 0.06, dur: 0.07, wave: "triangle", vel: 0.75 },
      { note: 79, t: 0.12, dur: 0.14, wave: "triangle", vel: 0.8 },
    ],
  };

  function playSfx(kind = "reply") {
    if (typeof window === "undefined") return;
    const ctx = ensureSfxAudio();
    if (!ctx) return;
    const fire = () => {
      const notes = SFX_PATTERNS[kind] || SFX_PATTERNS.reply;
      const base = ctx.currentTime + 0.01;
      for (const n of notes) {
        const osc = ctx.createOscillator();
        osc.type = n.wave || "triangle";
        const freq = midiToFreq(n.note, 0);
        osc.frequency.setValueAtTime(freq, base + n.t);

        const flt = ctx.createBiquadFilter();
        flt.type = "lowpass";
        flt.frequency.setValueAtTime(n.wave === "square" || n.wave === "sawtooth" ? 2600 : 4800, base + n.t);

        const g = ctx.createGain();
        const peak = 0.28 * (n.vel || 0.7);
        const start = base + n.t;
        const end = start + n.dur;
        g.gain.setValueAtTime(0.0001, start);
        g.gain.linearRampToValueAtTime(peak, start + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0001, end + 0.04);

        osc.connect(flt);
        flt.connect(g);
        g.connect(sfxGain);
        osc.start(start);
        osc.stop(end + 0.06);
      }
    };
    if (ctx.state === "suspended") {
      ctx.resume().then(fire).catch(() => {});
    } else {
      fire();
    }
  }

  const api = {
    toggle,
    start,
    stop,
    unlockIfWanted,
    playSfx,
    isPlaying: () => playing,
    isAudioRunning: () => Boolean(playing && audioCtx && audioCtx.state === "running"),
    getFrequencyData,
    parseMidi,
  };
  if (typeof window !== "undefined") window.AmadeusMIDI = api;
  if (typeof globalThis !== "undefined") globalThis.__AmadeusMIDI = api;
})();
