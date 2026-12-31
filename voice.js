// The app's voice. The work happens in voice-worker.js, off the main thread.
// Female voices in the model (5-9 are male).
export const VOICES = [[2, 'Clear and lively'], [4, 'Warm and gentle'], [0, 'Calm'], [3, 'Confident']];
const PAUSE = 0.2; // seconds between sentences
const JOIN = 0.01; // overlap between two parts of one sentence
const LOUDNESS = { 0: 1.6, 2: 1.65, 3: 1.85, 4: 2.3 }; // evens out the voices

// Whole sentences, so the voice keeps its natural flow. Only a very long one is
// cut, at a comma, because the model can't take more.
const SENTENCE = /(?:[^.!?]|(?<=\b(?:Dr|Dra|Sr|Sra|Srta|Mr|Mrs|Ms|St|vs|[ap]|[ap]\.?m|\d))\.(?=\s?\S))+[.!?]*["')]*\s*|[.!?]+/gi;
export function sentences(text) {
  const out = [];
  for (const s of text.match(SENTENCE) || [text]) {
    if (out.length && (out.at(-1).length < (out.length === 1 ? 12 : 25) || s.trim().length < 12)) out[out.length - 1] += s; else out.push(s);
  }
  return out.flatMap(s => s.length < 220 ? [s] : s.match(/.{60,200}?[,;:](?=\s)|.+$/gs)).map(s => s.trim()).filter(Boolean);
}

export const voice = { state: 'off', progress: 0, id: 2, out: null, onchange() {} }; // off | downloading | building | ready | failed
let cost = 1; // seconds of work per second of speech, at 5 steps; measured on this phone
// More steps sound better but take longer. Under 5, words start to slur.
const steps = first => first ? 5 : cost < 0.45 ? 8 : cost < 0.65 ? 6 : 5;
export const voiceCost = () => cost;
let worker, nextId = 1, settle;
const jobs = new Map();

export const IPHONE = /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
const CORES = Math.min(IPHONE ? 2 : 4, navigator.hardwareConcurrency || 1);

export function loadVoice(threads = CORES) {
  if (worker) return;
  worker = new Worker('voice-worker.js', { type: 'module' });
  voice.ready ||= new Promise(r => { settle = r; });
  voice.threads = self.crossOriginIsolated ? threads : 1;
  // Several cores are faster, but if that doesn't work here, go back to one.
  let stuck;
  const failed = () => {
    clearTimeout(stuck); worker?.terminate(); worker = null;
    if (voice.threads > 1 && voice.state !== 'ready') loadVoice(1); else change('failed');
  };
  const change = (state, progress = 0) => {
    voice.state = state; voice.progress = progress; voice.onchange();
    if (state === 'ready' || state === 'failed') settle(state === 'ready');
  };
  change('downloading');
  worker.onmessage = ({ data: m }) => {
    if (m.id) return jobs.get(m.id)?.(m);
    if (m.progress !== undefined) change('downloading', m.progress);
    if (m.building) { change('building'); stuck = setTimeout(failed, threads > 1 ? 25000 : 90000); }
    if (m.ready) { clearTimeout(stuck); cost = m.cost; change('ready'); }
    if (m.error) failed();
  };
  worker.onerror = failed;
  worker.postMessage({ load: true, voice: voice.id, threads });
}

// Speech for one stretch of translation. add() starts making it at once, long
// before it is needed; playAll() plays any number of stretches as one.
export function prepare(lang) {
  const id = nextId++, parts = [], pieces = [], clauses = new Set(), level = LOUDNESS[voice.id];
  const job = { parts, level, wake() {}, complete: () => job.stopped || !job.left, left: 0, chars: [], stopped: false, add, stop };
  jobs.set(id, m => {
    if (m.error) { stop(); return; }
    m.at = performance.now(); m.clause = clauses.has(m.piece); parts.push(m);
    if (m.last) {
      cost = cost * 0.7 + m.cost * 5 / pieces[m.piece] * 0.3;
      if (!--job.left) jobs.delete(id);
    }
    job.wake();
  });
  function add(text) {
    const list = sentences(text);
    // A long opening sentence is made in two phrases, to be heard sooner. Of its
    // commas, take the one that gives the earliest start without a gap later on.
    if (!pieces.length && list[0]?.length > 45) {
      const whole = list[0], begins = a => a * cost + Math.max(0, (whole.length - a) * cost * 1.1 - a);
      const commas = [...whole.matchAll(/[,;:](?=\s)/g)].map(m => m.index + 1).filter(a => a >= 14 && whole.length - a >= 14);
      const best = commas.sort((a, b) => begins(a) - begins(b))[0];
      if (best && begins(best) < whole.length * cost * 0.8) { clauses.add(0); list.splice(0, 1, whole.slice(0, best), whole.slice(best).trim()); }
    }
    for (const piece of list) {
      const n = steps(!pieces.length);
      worker.postMessage({ id, piece: pieces.length, text: piece, lang, voice: voice.id, steps: n });
      pieces.push(n); job.chars.push(piece.length); job.left++; jobs.has(id) || jobs.set(id, () => {});
    }
  }
  function stop() { worker?.postMessage({ stop: id }); job.stopped = true; jobs.delete(id); job.wake(); }
  return job;
}

// Plays each job as soon as it has any sound. next(i) resolves to the i-th job,
// null to skip it, or undefined at the end. Resolves true if anything was heard.
export async function playAll(next, ctx, signal, onstart = () => {}) {
  const playing = new Set();
  let at = 0, pause = 0, begun = false;
  if (!voice.out) { voice.out = ctx.createAnalyser(); voice.out.fftSize = 2048; voice.out.connect(ctx.destination); }
  signal.addEventListener('abort', () => playing.forEach(s => { try { s.stop(); } catch { /* already ended */ } }));
  for (let n = 0; !signal.aborted; n++) {
    const job = await next(n);
    if (job === undefined) break;
    if (!job) continue;
    for (let i = 0; !signal.aborted;) {
      if (i >= job.parts.length) {
        if (job.complete()) break;
        await new Promise(r => { job.wake = r; signal.addEventListener('abort', r, { once: true }); });
        continue;
      }
      const { samples, rate, last, rest, total, clause, at: made } = job.parts[i], starts = !i || job.parts[i - 1].last;
      const length = samples.length / rate;
      at = Math.max(at + (starts ? pause : -JOIN), ctx.currentTime + 0.02);
      if (starts && !last && !job.parts[i + 1]) {
        // Never run dry in the middle of a sentence: start only when its second
        // part is sure to be ready in time.
        const ready = ctx.currentTime + rest * 1.2 - (performance.now() - made) / 1000;
        at = Math.max(at, ready - length + 0.03);
      }
      if (!begun && job.chars[1] && !job.parts.some(p => p.piece === 1)) {
        // Hold the very start if that avoids a gap: briefly before a new sentence,
        // and as long as it takes in the middle of one.
        const need = rest + job.chars[1] * total / job.chars[0] * cost * 0.9 - (performance.now() - made) / 1000 * (last ? 1 : 0);
        at += Math.min(clause ? 9 : 0.4, Math.max(0, need - total));
      }
      i++;
      pause = clause ? 0.06 : PAUSE; // only a breath after a comma
      if (!playing.size && !begun) { begun = true; setTimeout(onstart, Math.max(0, at - ctx.currentTime) * 1000); }
      const buf = ctx.createBuffer(1, samples.length, rate), s = ctx.createBufferSource(), gain = ctx.createGain();
      buf.copyToChannel(samples, 0);
      s.buffer = buf; s.connect(gain).connect(voice.out);
      // Fades: no clicks at the ends, and a seamless join in the middle.
      const over = at + length;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(job.level, at + JOIN);
      gain.gain.setValueAtTime(job.level, over - JOIN);
      gain.gain.linearRampToValueAtTime(0, over);
      s.start(at); at = over;
      s.onended = () => playing.delete(s);
      playing.add(s);
    }
  }
  if (!at) return false;
  while (!signal.aborted && ctx.currentTime < at) await new Promise(r => setTimeout(r, 60));
  return true;
}
