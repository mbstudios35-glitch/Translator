// The app's voice. The work happens in voice-worker.js, off the main thread.
// Female voices in the model (5-9 are male).
export const VOICES = [[2, 'Clear and lively'], [4, 'Warm and gentle'], [0, 'Calm'], [3, 'Confident']];
const PAUSE = 0.2; // seconds between sentences


export const voice = { state: 'off', progress: 0, id: 2, out: null, onchange() {} }; // off | downloading | building | ready | failed
let cost = 1; // seconds of work per second of speech, at 5 steps; measured on this phone
// More steps sound better but take longer. Under 5, words start to slur.
const steps = () => cost < 0.5 ? 8 : cost < 0.75 ? 6 : 5;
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
    if (m.ready) { cost = m.cost; change('ready'); }
    if (m.error) { worker.terminate(); worker = null; change('failed'); }
  };
  worker.onerror = () => { worker = null; change('failed'); };
  worker.postMessage({ load: true, voice: voice.id });
}

// How long to hold the first sentence so that later ones are always ready in time
// and the speech never stops to wait for them.
function headStart({ samples, rate, cost, chars, left, at }, ready) {
  let played = samples.length / rate, made = -(performance.now() - at) / 1000, wait = 0;
  const perChar = played / chars;
  left.forEach((n, i) => {
    made += n * perChar * cost;
    if (i + 1 >= ready) wait = Math.max(wait, made * 1.15 - played);
    played += PAUSE + n * perChar;
  });
  return wait;
}

// Starts making the speech at once; play() can be called later.
export function prepare(text, lang) {
  const id = nextId++, chunks = [], used = steps();
  let finished = false, wake = () => {};
  jobs.set(id, m => {
    if (m.samples) { m.at = performance.now(); chunks.push(m); cost = cost * 0.7 + m.cost * 5 / used * 0.3; }
    if (m.done || m.error) { finished = true; jobs.delete(id); }
    wake();
  });
  worker.postMessage({ id, text, lang, voice: voice.id, steps: used });

  const stop = () => { worker?.postMessage({ stop: id }); finished = true; jobs.delete(id); wake(); };

  // Resolves true once everything has been heard, false if there was no sound.
  async function play(ctx, signal) {
    const playing = new Set();
    let at = 0;
    if (!voice.out) { voice.out = ctx.createAnalyser(); voice.out.fftSize = 2048; voice.out.connect(ctx.destination); }
    const halt = () => { stop(); playing.forEach(s => { try { s.stop(); } catch { /* already ended */ } }); };
    signal.addEventListener('abort', halt);
    for (let i = 0; !signal.aborted;) {
      if (i < chunks.length) {
        const first = i === 0, chunk = chunks[i++], { samples, rate } = chunk;
        if (first) at = ctx.currentTime + headStart(chunk, chunks.length) - PAUSE;
        const buf = ctx.createBuffer(1, samples.length, rate), s = ctx.createBufferSource(), gain = ctx.createGain();
        buf.copyToChannel(samples, 0);
        const level = Math.min(3, 0.85 / samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0.01)); // even loudness
        s.buffer = buf; s.connect(gain).connect(voice.out);
        at = Math.max(at + PAUSE, ctx.currentTime + 0.05);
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
