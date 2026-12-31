// The app's voice. The work happens in voice-worker.js, off the main thread.
const VOICE = 4;   // F5 "kind, gentle, soft-spoken". 0-4 are female, 5-9 male.
const STEPS = 5;   // fewer is faster but starts to slur words
const SPEED = 1;

export const voice = { state: 'off', progress: 0, onchange() {} }; // off | downloading | building | ready | failed
let worker, nextId = 1, settle;
const jobs = new Map();

export function loadVoice() {
  if (worker) return;
  worker = new Worker('voice-worker.js', { type: 'module' });
  voice.ready = new Promise(r => { settle = r; });
  const change = (state, progress = 0) => {
    voice.state = state; voice.progress = progress; voice.onchange();
    if (state === 'ready' || state === 'failed') settle(state === 'ready');
  };
  change('downloading');
  worker.onmessage = ({ data: m }) => {
    if (m.id) return jobs.get(m.id)?.(m);
    if (m.progress !== undefined) change('downloading', m.progress);
    if (m.building) change('building');
    if (m.ready) change('ready');
    if (m.error) { worker.terminate(); worker = null; change('failed'); }
  };
  worker.onerror = () => { worker = null; change('failed'); };
  worker.postMessage({ load: true, voice: VOICE });
}

// Starts making the speech at once; play() can be called later.
export function prepare(text, lang) {
  const id = nextId++, chunks = [];
  let finished = false, wake = () => {};
  jobs.set(id, m => {
    if (m.samples) chunks.push(m);
    if (m.done || m.error) { finished = true; jobs.delete(id); }
    wake();
  });
  worker.postMessage({ id, text, lang, steps: STEPS, speed: SPEED });

  const stop = () => { worker?.postMessage({ stop: id }); finished = true; jobs.delete(id); wake(); };

  // Resolves true once everything has been heard, false if there was no sound.
  async function play(ctx, signal) {
    const playing = new Set();
    let at = 0;
    const halt = () => { stop(); playing.forEach(s => { try { s.stop(); } catch { /* already ended */ } }); };
    signal.addEventListener('abort', halt);
    for (let i = 0; !signal.aborted;) {
      if (i < chunks.length) {
        const { samples, rate } = chunks[i++];
        const buf = ctx.createBuffer(1, samples.length, rate), s = ctx.createBufferSource(), gain = ctx.createGain();
        buf.copyToChannel(samples, 0);
        const level = Math.min(3, 0.85 / samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0.01)); // even loudness
        s.buffer = buf; s.connect(gain).connect(ctx.destination);
        at = Math.max(at + 0.12, ctx.currentTime + 0.05);
        // Short fades, so phrases never start or stop with a click.
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(level, at + 0.01);
        gain.gain.setValueAtTime(level, at + Math.max(0.01, buf.duration - 0.02));
        gain.gain.linearRampToValueAtTime(0, at + buf.duration);
        s.start(at); at += buf.duration;
        playing.add(s);
      } else if (finished) break;
      else await new Promise(r => { wake = r; });
    }
    if (!playing.size) return false;
    while (!signal.aborted && ctx.currentTime < at) await new Promise(r => setTimeout(r, 60));
    return true;
  }
  return { play, stop };
}
