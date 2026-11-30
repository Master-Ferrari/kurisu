(() => {
  // Lightweight Standard MIDI File parser + WebAudio chiptune synth for "Hacking to the Gate.mid"
  let audioCtx = null;
  let masterGain = null;
  let parsedTrack = null;
  let playing = false;
  let schedulerTimer = null;
  let startTime = 0;
  let nextIdx = 0;

  function readVarLen(view, pos) {
    let val = 0;
    while (pos.i < view.byteLength) {
      const b = view.getUint8(pos.i++);
      val = (val << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) break;
    }
    return val;
  }

  function parseMidi(buffer) {
    const view = new DataView(buffer);
    const tracks = [];
    let off = 0;
    if (view.getUint32(0) !== 0x4d546864) throw new Error("Not a MIDI file");
    const headerLen = view.getUint32(4);
    const numTracks = view.getUint16(10);
    const division = view.getUint16(12);
    off = 8 + headerLen;

    const rawEvents = [];
    for (let t = 0; t < numTracks && off + 8 <= view.byteLength; t++) {
      if (view.getUint32(off) !== 0x4d54726b) break;
      const len = view.getUint32(off + 4);
      const end = off + 8 + len;
      const pos = { i: off + 8 };
      let tick = 0;
      let running = 0;
      while (pos.i < end) {
        tick += readVarLen(view, pos);
        let status = view.getUint8(pos.i);
        if (status < 0x80) {
          status = running;
        } else {
          pos.i++;
          if (status < 0xf0) running = status;
        }
        const type = status & 0xf0;
        const ch = status & 0x0f;
        if (status === 0xff) {
          const meta = view.getUint8(pos.i++);
          const mlen = readVarLen(view, pos);
          if (meta === 0x51 && mlen === 3) {
            const usPerBeat = (view.getUint8(pos.i) << 16) | (view.getUint8(pos.i + 1) << 8) | view.getUint8(pos.i + 2);
            rawEvents.push({ tick, kind: "tempo", usPerBeat });
          }
          pos.i += mlen;
        } else if (status === 0xf0 || status === 0xf7) {
          const slen = readVarLen(view, pos);
          pos.i += slen;
        } else if (type === 0x90 || type === 0x80) {
          const note = view.getUint8(pos.i++);
          const vel = view.getUint8(pos.i++);
          if (ch !== 9) {
            rawEvents.push({ tick, kind: type === 0x90 && vel > 0 ? "on" : "off", ch, note, vel });
          }
        } else if (type === 0xc0 || type === 0xd0) {
          pos.i += 1;
        } else {
          pos.i += 2;
        }
      }
      off = end;
    }

    rawEvents.sort((a, b) => a.tick - b.tick);
    let usPerBeat = 500000;
    let lastTick = 0;
    let sec = 0;
    const active = new Map();
    const notes = [];

    for (const ev of rawEvents) {
      sec += ((ev.tick - lastTick) * (usPerBeat / 1e6)) / division;
      lastTick = ev.tick;
      if (ev.kind === "tempo") {
        usPerBeat = ev.usPerBeat;
      } else if (ev.kind === "on") {
        const k = `${ev.ch}:${ev.note}`;
        if (active.has(k)) {
          const prev = active.get(k);
          notes.push({ start: prev.start, dur: Math.max(0.04, Math.min(2.0, sec - prev.start)), note: ev.note, vel: prev.vel, ch: ev.ch });
        }
        active.set(k, { start: sec, vel: ev.vel });
      } else if (ev.kind === "off") {
        const k = `${ev.ch}:${ev.note}`;
        const prev = active.get(k);
        if (prev) {
          active.delete(k);
          notes.push({ start: prev.start, dur: Math.max(0.04, Math.min(2.0, sec - prev.start)), note: ev.note, vel: prev.vel, ch: ev.ch });
        }
      }
    }
    notes.sort((a, b) => a.start - b.start);
    return { notes, duration: Math.max(1, sec + 0.5) };
  }

  function midiToFreq(n) {
    return 440 * Math.pow(2, (n - 69) / 12);
  }

  function scheduleChunk() {
    if (!playing || !audioCtx || !parsedTrack) return;
    const lookahead = 0.35;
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
      const when = Math.max(now, startTime + n.start);
      const osc = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      osc.type = n.note < 52 ? "triangle" : n.ch % 2 === 0 ? "square" : "sawtooth";
      osc.frequency.setValueAtTime(midiToFreq(n.note), when);
      const amp = Math.min(0.16, (n.vel / 127) * 0.14);
      g.gain.setValueAtTime(0.0001, when);
      g.gain.linearRampToValueAtTime(amp, when + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, when + n.dur);
      osc.connect(g);
      g.connect(masterGain);
      osc.start(when);
      osc.stop(when + n.dur + 0.02);
    }
  }

  async function start() {
    if (playing) return true;
    if (!parsedTrack) {
      const res = await fetch("/app/assets/hacking-to-the-gate.mid");
      if (!res.ok) throw new Error("MIDI asset unavailable");
      parsedTrack = parseMidi(await res.arrayBuffer());
    }
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
      masterGain = audioCtx.createGain();
      masterGain.gain.value = 0.22;
      masterGain.connect(audioCtx.destination);
    }
    if (audioCtx.state === "suspended") await audioCtx.resume();
    playing = true;
    startTime = audioCtx.currentTime + 0.05;
    nextIdx = 0;
    scheduleChunk();
    schedulerTimer = setInterval(scheduleChunk, 120);
    return true;
  }

  function stop() {
    playing = false;
    clearInterval(schedulerTimer);
    schedulerTimer = null;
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

  window.AmadeusMIDI = { toggle, start, stop, isPlaying: () => playing };
})();
