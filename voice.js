// The app's voice. The work happens in voice-worker.js, off the main thread.
// Female voices in the model (5-9 are male).
export const VOICES = [[2, 'Clear and lively · Clara y alegre'], [4, 'Warm and gentle · Cálida y suave'], [0, 'Calm · Tranquila'], [3, 'Confident · Segura']];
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
  voice.lastWord = performance.now();
  worker.onmessage = ({ data: m }) => {
    voice.lastWord = performance.now();
    if (m.saved) { voice.saved = true; voice.onchange(); }
    if (m.id) return jobs.get(m.id)?.(m);
    if (m.progress !== undefined) change('downloading', m.progress);
    if (m.building) { change('building'); stuck = setTimeout(failed, threads > 1 ? 25000 : 90000); }
    if (m.ready) { voice.saved = true; clearTimeout(stuck); cost = m.cost; change('ready'); }
    if (m.error) failed();
  };
  worker.onerror = failed;
  worker.postMessage({ load: true, voice: voice.id, threads });
}

// One phrase of speech, made in the background. Phrases are remembered, so when a
// translation is redone with more words, what was already made is ready at once.
const made = new Map();
function phrase(text, lang, first) {
  const key = `${voice.id}|${lang}|${text}`;
  let p = made.get(key);
  if (!p) {
    const id = nextId++, n = steps(first);
    p = { key, id, chars: text.length, parts: [], asked: performance.now(), done: false, users: 0, wake() {} };
    jobs.set(id, m => {
      if (m.error) p.done = p.failed = true;
      else { m.at = performance.now(); p.parts.push(m); p.done = m.last; }
      if (m.last) cost = cost * 0.7 + m.cost * 5 / n * 0.3;
      if (p.done) jobs.delete(id);
      if (p.failed) made.delete(key);
      p.wake();
    });
    worker.postMessage({ id, text, lang, voice: voice.id, steps: n });
    made.set(key, p);
    for (const old of made.values()) { if (made.size <= 40) break; if (old.done || !old.users) made.delete(old.key); }
  }
  p.users++;
  return p;
}
function letGo(p, keep) {
  if (--p.users > 0 || p.done || keep) return;
  worker?.postMessage({ stop: p.id });
  jobs.delete(p.id); made.delete(p.key);
  p.done = p.failed = true; p.wake();
}

// Where a long opening sentence can be made in two, to be heard sooner: the comma
// or joining word that gives the earliest start without a gap later on.
function openingCut(whole) {
  if (whole.length <= 24) return 0;
  const begins = a => a * cost + Math.max(0, (whole.length - a) * cost * 1.1 - a);
  const fits = a => a >= 10 && whole.length - a >= 10;
  const pick = list => list.filter(fits).sort((a, b) => begins(a) - begins(b))[0];
  const comma = pick([...whole.matchAll(/[,;:](?=\s)/g)].map(m => m.index + 1));
  if (comma && begins(comma) < whole.length * cost * 0.8) return comma;
  const word = pick([...whole.matchAll(/\s(?=(?:pero|porque|cuando|para que|y|and|but|because|when|so)\s)/gi)].map(m => m.index));
  return word && begins(word) < whole.length * cost * 0.65 ? word : 0;
}

// Speech for one stretch of translation. add() starts making it at once, long
// before it is needed; playAll() plays any number of stretches as one.
export function prepare(lang) {
  const job = { list: [], add, stop };
  function add(text) {
    const list = sentences(text), cut = job.list.length ? 0 : openingCut(list[0] || '');
    if (cut) {
      const a = list[0].slice(0, cut).trim(), b = list[0].slice(cut).trim();
      list.splice(0, 1, /[,;:]$/.test(a) ? a : a + ',', b);
    }
    for (const text of list) job.list.push({ text, clause: !!cut && !job.list.length, p: phrase(text, lang, !job.list.length) });
  }
  // keepFirst: this is about to be redone with more words, and a finished first
  // sentence will most likely be the same again.
  function stop(keepFirst) {
    job.list.forEach((item, i) => letGo(item.p, keepFirst === true && i === 0 && job.list.length > 1));
    job.list = [];
  }
  return job;
}

// Plays each job as soon as it has any sound. next(i) resolves to the i-th job,
// null to skip it, or undefined at the end. Resolves to { heard, broken }: whether there
// was any sound, and which job could not be finished (-1: none).
export async function playAll(next, ctx, signal, onstart = () => {}) {
  const playing = new Set();
  let at = 0, pause = 0, begun = false, broken = -1, told = -1; // onstart(n) is called as job n is first heard
  signal.addEventListener('abort', () => playing.forEach(s => { try { s.stop(); } catch { /* already ended */ } }));
  if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise(r => setTimeout(r, 1500))]).catch(() => {});
  play: for (let n = 0; !signal.aborted; n++) {
    const job = await next(n);
    if (job === undefined) break;
    for (const [k, { p, clause }] of (job ? [...job.list] : []).entries()) {
      for (let i = 0; !signal.aborted;) {
        if (i >= p.parts.length) {
          if (p.failed) { broken = n; break play; }
          if (p.done) break;
          await new Promise(r => { p.wake = r; signal.addEventListener('abort', r, { once: true }); setTimeout(r, 3000); });
          if (!p.done && performance.now() - Math.max(voice.lastWord, p.asked) > 10000) restartVoice(); // it has died
          continue;
        }
        const { samples, rate, last, rest, total, at: ready } = p.parts[i], length = samples.length / rate;
        const since = (performance.now() - ready) / 1000;
        at = Math.max(at + (i ? -JOIN : pause), ctx.currentTime + 0.02);
        // Never run dry in the middle of a sentence: start only when its second
        // part is sure to be ready in time.
        if (!i && !last && !p.parts[1]) at = Math.max(at, ctx.currentTime + rest * 1.2 - since - length + 0.03);
        const after = job.list[k + 1]?.p;
        if (!begun && after && !after.parts.length) {
          // Hold the very start if that avoids a gap: briefly before a new sentence,
          // and as long as it takes in the middle of one.
          const need = rest + after.chars * total / p.chars * cost * 0.9 - (last ? since : 0);
          at += Math.min(clause ? 9 : 0.4, Math.max(0, need - total));
        }
        i++;
        pause = clause ? 0.06 : PAUSE; // only a breath in the middle of a sentence
        begun = true;
        if (told !== n) { told = n; setTimeout(onstart, Math.max(0, at - ctx.currentTime) * 1000, n); }
        const buf = ctx.createBuffer(1, samples.length, rate), s = ctx.createBufferSource(), gain = ctx.createGain();
        buf.copyToChannel(samples, 0);
        s.buffer = buf; s.connect(gain).connect(ctx.destination);
        // Fades: no clicks at the ends, and a seamless join in the middle.
        const over = at + length, level = LOUDNESS[voice.id];
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(level, at + JOIN);
        gain.gain.setValueAtTime(level, over - JOIN);
        gain.gain.linearRampToValueAtTime(0, over);
        s.start(at); at = over;
        s.onended = () => playing.delete(s);
        playing.add(s);
      }
    }
  }
  // Wait for it to finish; if the phone's sound has stalled, nudge it, then give up.
  let seen = ctx.currentTime, moved = performance.now(), heard = begun;
  while (begun && !signal.aborted && ctx.currentTime < at) {
    await new Promise(r => setTimeout(r, 60));
    if (ctx.currentTime !== seen) { seen = ctx.currentTime; moved = performance.now(); }
    else if (performance.now() - moved > 4000) { heard = false; break; }
    else if (performance.now() - moved > 1000) ctx.resume().catch(() => {});
  }
  if (!heard) playing.forEach(s => { try { s.stop(); } catch { /* already ended */ } });
  return { heard, broken };
}

// After the phone has had the app asleep, make sure the voice is still alive.
export function checkVoice() {
  if (voice.state !== 'ready') return;
  const dead = setTimeout(restartVoice, 6000);
  jobs.set('ping', () => { clearTimeout(dead); jobs.delete('ping'); });
  worker.postMessage({ ping: true });
}

function restartVoice() {
  worker?.terminate(); worker = null;
  const lost = [...made.values()].filter(p => !p.done);
  made.clear(); jobs.clear();
  voice.ready = null;
  loadVoice(1);
  for (const p of lost) { p.done = p.failed = true; p.wake(); }
}
