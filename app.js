import { Detector } from './detector.js';
import { translate, warm, findModels, DEFAULT_MODELS } from './gemini.js';
import { voice, VOICES, loadVoice, checkVoice, voiceCost, prepare, playAll, sentences } from './voice.js';

const $ = id => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode: key lasts until the app closes */ } },
};

let key = store.get('key'), models = store.get('models').split(',').filter(Boolean);
if (!models.length) models = DEFAULT_MODELS;
let state = 'starting', ctx, stream, source, detector, wake, opening = false, muted = false, heardMic = 0, opened = 0, alive = false, session = 0;
let deviceVoice = false; // phones only allow their built-in voice after a tap

// States: starting, listening, thinking (translating), speaking, done (finished
// speaking, the text stays), failed (done, but something is missing), stopped.
const STATUS = {
  starting: 'Starting… · Iniciando…', listening: 'Listening · Escuchando', thinking: 'Translating · Traduciendo',
  speaking: 'Speaking · Hablando', done: 'Done · Listo', stopped: 'Tap to start · Toque para empezar',
};
// Each button reads the same in both languages.
function label(id, en, es) { const [a, b] = $(id).querySelectorAll('b, span'); a.textContent = en; b.textContent = es; }
const twoLines = text => text.replaceAll(' · ', '\n'); // English above, Spanish below
function show(next, status, hint = '') {
  state = document.body.dataset.state = next;
  const after = ['thinking', 'speaking', 'done', 'failed'].includes(next);
  $('translate').hidden = !(next === 'listening' || next === 'failed');
  $('more').hidden = !after;
  $('replay').hidden = !(next === 'done' || (next === 'failed' && shownPart()));
  // While listening it keeps its place even when not needed yet, so that the
  // Translate button never moves.
  $('again').hidden = !(after || next === 'listening');
  $('again').classList.toggle('unneeded', next === 'listening' && !hasSpeech());
  $('mute').hidden = next !== 'listening';
  next === 'failed' ? label('translate', 'Try again', 'Intentar otra vez') : label('translate', 'Translate', 'Traducir');
  next === 'done' ? label('again', 'New message', 'Mensaje nuevo') : label('again', 'Start over', 'Empezar de nuevo');
  $('status').textContent = twoLines(status ?? STATUS[next]);
  $('hint').textContent = twoLines(hint || (next === 'listening' ? voiceNote() : ''));
  $('time').textContent = '';
  $('orb').style.setProperty('--level', 1);
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.body).getPropertyValue('--bg').trim();
}

function voiceNote() {
  if (voice.state === 'downloading' && !voice.saved) return voice.progress ? `Getting the voice, one time only · Descargando la voz, solo una vez: ${voice.progress}%` : '';
  return voice.state === 'failed' ? 'Using the phone’s own voice · Usando la voz del teléfono' : '';
}
voice.onchange = () => { if (state === 'listening' && !detector?.talking) $('hint').textContent = twoLines(voiceNote()); };

// Go on listening; what has been said so far stays.
function listen(hint) { show('listening', muted ? 'Muted · En silencio' : undefined, hint); }
const hasSpeech = () => segs.length > 0 || !!ahead || !!detector?.talking;

// ---------- Microphone ----------
async function open() {
  if (!key) return setup();
  if (opening || stream) return;
  opening = true;
  const run = session;
  let mic;
  const giveBack = () => { mic?.getTracks().forEach(t => t.stop()); if (stream === mic) stream = null; };
  show('starting');
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'play-and-record';
    mic = await navigator.mediaDevices.getUserMedia({
      // Echo cancelling makes phones play everything at phone-call quality, so it stays off.
      audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: false },
    });
    if (run !== session || document.hidden) return giveBack();
    stream = mic;
    ctx ||= new AudioContext();
    await (ctx.micReady ||= ctx.audioWorklet.addModule('mic-worklet.js'));
    // Allowed without a tap while the mic is live; never wait forever for it.
    await Promise.race([ctx.resume(), new Promise(r => setTimeout(r, 1500))]);
    if (run !== session) return giveBack();
    if (ctx.state !== 'running') { close(); return show('stopped'); }
    if (!stream) return;

    detector = new Detector(ctx.sampleRate, handlers);
    const node = new AudioWorkletNode(ctx, 'mic', { numberOfOutputs: 0 });
    node.port.onmessage = ({ data }) => {
      heardMic = performance.now();
      alive ||= data.some(v => v !== 0);
      // Only while listening, and not the last bit of the app's own voice.
      if (state !== 'listening' || document.hidden || performance.now() < deafUntil) return;
      const rms = detector.push(muted ? new Float32Array(data.length) : data);
      $('orb').style.setProperty('--level', 1 + Math.min(0.7, rms * 6));
    };
    source = ctx.createMediaStreamSource(stream);
    source.connect(node);
    heardMic = opened = performance.now(); alive = false;
    stream.getAudioTracks()[0].onended = () => { sleep(true); wakeUp(); }; // a phone call, for example
    listen(segs.length ? 'What you said is still here · Se guardó lo que dijo' : '');
    navigator.wakeLock?.request('screen').then(w => { wake = w; }, () => {});
  } catch (e) {
    if (run !== session) return giveBack(); // left the app meanwhile
    close();
    if (e.name === 'NotAllowedError') show('stopped', 'Microphone is off · Micrófono apagado', 'Allow the microphone, then tap here · Permita el micrófono y toque aquí');
    else show('stopped', 'Could not open the microphone · No se pudo abrir el micrófono', 'Tap to try again · Toque para intentar otra vez');
  } finally { opening = false; }
}

function stopTurn() {
  dropAhead(); current?.ctrl.abort(); [...segs, ...(current?.list || [])].forEach(s => s.drop()); current = null; segs = [];
  window.speechSynthesis?.cancel();
}

function close(keep) {
  if (!keep) stopTurn();
  stream?.getTracks().forEach(t => { t.onended = null; t.stop(); });
  source?.disconnect(); wake?.release().catch(() => {});
  stream = source = wake = null;
}

// ---------- One turn: hear, translate, speak ----------
// Someone's turn is a list of stretches ("segs"). Each is translated and voiced
// while they are still talking, so the start is ready the moment they stop.
// A stretch is settled once it is long enough and ended in a real pause, so that
// sentences are rarely split.
// One that was reopened with Keep talking is best redone whole, with what follows.
const settled = (seg, quietMs) => seg.seconds >= 10 || (!seg.reopened && ((seg.seconds >= 6 && quietMs >= 500) || (seg.seconds >= 4 && quietMs >= 2500)));
let segs = [], ahead = null; // said so far: stretches that are settled, and the latest one
let current = null; // the turn being translated or shown: { ctrl, list }
let deafUntil = 0;

// Google allows so many requests a minute. Starting early at every little pause
// would use them up in a long talk, so from a certain point only pieces that will
// be kept are sent before the end.
let asks = [];
const busy = () => { asks = asks.filter(t => performance.now() - t < 60000); return asks.length >= 14; };

// How many seconds of it are actually speech.
function spokenSeconds(samples) {
  const n = 1024, levels = [];
  for (let i = 0; i + n <= samples.length; i += n) { let s = 0; for (let j = i; j < i + n; j++) s += samples[j] * samples[j]; levels.push(Math.sqrt(s / n)); }
  const top = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.9)] || 1;
  return levels.filter(l => l > top * 0.2).length * n / ctx.sampleRate;
}

// Which language a text is in, going by its commonest words; '' if unclear.
const COMMON = {
  es: new Set('el la los las un una de del que y en es está estoy estás están esto por para con se le lo mi su sus te tu cómo pero más muy hoy qué dónde cuándo quién sí yo ella usted ustedes hola gracias buenos buenas días tengo tiene quiero puede favor señor señora bien ya si al hay ser fue ahora aquí también porque mañana duele necesita necesito'.split(' ')),
  en: new Set('the an of and to in is are was were i you she it we they my your his her their this that for with not have do does did what where when who how why but on at be can will would please hello hi thank thanks yes good morning today tomorrow very much am need needs want from if so there here now hurts let up out'.split(' ')),
};
function languageOf(text) {
  const list = text.toLowerCase().match(/[a-záéíóúüñ]+/g) || [];
  let es = (text.match(/[¿¡ñáéíóú]/g) || []).length ? 1 : 0, en = 0;
  for (const w of list) { if (COMMON.es.has(w)) es++; if (COMMON.en.has(w)) en++; }
  const enough = list.length <= 3 ? 1 : 2;
  return es > en * 2 && es >= enough ? 'es' : en > es * 2 && en >= enough ? 'en' : '';
}

// Just the words, to compare two texts.
const plain = s => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9 ]/g, '').split(' ').filter(Boolean).join(' ');

function begin(samples, before) {
  asks.push(performance.now());
  const rate = ctx.sampleRate;
  const ctrl = new AbortController(), { signal } = ctrl;
  const seg = { samples, seconds: samples.length / ctx.sampleRate, failed: false, speech: null, data: null, drop(redo) { ctrl.abort(); seg.speech?.stop(redo); seg.speech = null; } };
  const asked = performance.now();
  let said = '', saidFrom = '';
  const speak = (language, text) => {
    if (languageOf(text) === language) return false; // not translated after all
    if (signal.aborted || voice.state !== 'ready') return false;
    seg.speech ||= prepare(language === 'en' ? 'es' : 'en');
    seg.speech.add(text);
    return true;
  };
  // What was said earlier in this turn, for context (whatever is known by now).
  const known = before.map(b => b.data).filter(Boolean).slice(-4);
  const context = known.length ? { heard: known.map(d => d.heard).join(' '), translation: known.map(d => d.translation).join(' ') } : null;
  // Voice the first sentence before the rest is known. Numbers wait for their
  // spelled-out form.
  let rush;
  const rushed = new Promise(r => { rush = r; });
  seg.hurry = rush;
  let voiced;
  seg.voiced = new Promise(r => { voiced = r; }); // all of it is being spoken, though the rest of the answer isn't in yet
  const ask = (list = models, before = context, note = '') => translate(key, list, samples, rate, signal, (language, text, spoken) => {
    if (languageOf(text) !== language && (seg.partial?.language !== language || text.length > seg.partial.text.length)) { seg.partial = { language, text }; seg.onpartial?.(); }
    if (spoken !== undefined) { // the whole translation is known
      const whole = (spoken || text).trim();
      if (!whole || (said && !whole.startsWith(said))) return;
      const rest = whole.slice(said.length).trim();
      if (rest && speak(language, rest)) { said = whole; saidFrom = language; seg.google ??= performance.now() - asked; voiced(); }
      return;
    }
    if (said || !/[.!?]\s+\S/.test(text)) return;
    const [first, next] = sentences(text);
    if (!next || /[\d$€%°&+=@/]/.test(first)) return;
    if (speak(language, first)) { said = first; saidFrom = language; }
  }, before, note, rushed);
  // Every piece matters: keep trying, waiting for the limit to pass if need be.
  const insist = async () => {
    const until = performance.now() + 75000;
    for (let pause = 400, bad = 0; ; pause = Math.min(8000, pause * 2)) {
      try { return await ask(); } catch (e) {
        const wait = Math.max(pause, e.status === 429 ? e.wait || 0 : 0);
        if (signal.aborted || e.badKey || performance.now() + wait > until || (e.status !== 429 && navigator.onLine && ++bad > 2)) throw e;
        if (current?.list.includes(seg) && state === 'thinking') $('hint').textContent = twoLines(e.status === 429 ? 'Waiting for Google’s limit… · Esperando el límite de Google…' : 'Trying again… · Intentando otra vez…');
        await new Promise(r => setTimeout(r, wait));
        if (signal.aborted) throw e;
      }
    }
  };
  const length = spokenSeconds(samples);
  seg.result = insist().then(async r => {
    // Given what came before, a short piece sometimes comes back empty, or as a repeat
    // of the earlier words. Then ask about it on its own: nothing may be left out.
    // Both halves in the same language? Then it was repeated, not translated.
    const from = languageOf(r.transcript || '') || r.language, to = languageOf(r.translation || '');
    const copied = r.transcript && plain(r.transcript) === plain(r.translation || '') && plain(r.transcript).split(' ').length > 2;
    if ((to && to === from) || copied) {
      const [spoke, want] = from === 'es' ? ['Spanish', 'English'] : ['English', 'Spanish'];
      const again = await ask(models, context, `The speaker is speaking ${spoke}. Write "translation" in ${want}, and "transcript" in ${spoke}.`).catch(() => r);
      if (languageOf(again.translation || '') !== from) r = { ...again, language: from };
    } else if (to) r.language = from;
    const now = plain(r.transcript || '');
    if (context && length > 0.3 && (!r.translation || (now.includes(' ') && ` ${plain(context.heard)} `.includes(` ${now} `)))) {
      const alone = await ask(models, null).catch(() => r);
      if (alone.translation) return alone;
    }
    // Far too few words for that much talking: something was skipped. Ask another.
    const size = x => (x.transcript || '').length;
    if (length < 5 || size(r) > length * 2.5 || models.length < 2) return r;
    const other = await ask(models.filter(m => m !== r.model)).catch(() => r);
    return size(other) > size(r) ? other : r;
  }).then(r => {
    seg.google ??= performance.now() - asked; seg.model = r.model;
    if (!r.translation || (r.language !== 'en' && r.language !== 'es')) { seg.speech?.stop(); seg.speech = null; seg.unclear = length > 1; return null; }
    const text = (r.spoken || r.translation).trim();
    if (said && (!text.startsWith(said) || saidFrom !== r.language)) { seg.speech?.stop(); seg.speech = null; said = ''; }
    const rest = text.slice(said.length).trim();
    if (rest) speak(r.language, rest);
    seg.data = { language: r.language, to: r.language === 'en' ? 'es' : 'en', text, translation: r.translation.trim(), heard: (r.transcript || '').trim() };
    return seg.data;
  });
  seg.result.catch(() => { seg.failed = true; }); // handled in turn(), or irrelevant once dropped
  return seg;
}

function dropAhead() { ahead?.drop(); ahead = null; }

const handlers = {
  start() {
    warm(key);
    if (!segs.length) clearWords();
    $('hint').textContent = ''; $('again').classList.remove('unneeded');
  },
  pause(samples) { if (samples.length / ctx.sampleRate >= 10 || !busy()) ahead = begin(samples, segs); },
  keep(quietMs) {
    if (ahead && settled(ahead, quietMs)) { segs.push(ahead); ahead = null; return true; }
    ahead?.drop(true); ahead = null; // it will be redone with what comes next
    return false;
  },
};

// The three buttons.
function translateNow() {
  if (state === 'failed') { // only what is missing is asked for again
    const { list } = current;
    for (const [i, s] of list.entries()) if (s.failed) list[i] = begin(s.samples, list.slice(0, i));
    return turn(list);
  }
  if (state !== 'listening') return;
  const samples = detector.take(), list = [...segs];
  if (ahead && detector.more) { ahead.drop(true); ahead = null; }
  if (ahead) list.push(ahead); else if (samples) list.push(begin(samples, segs));
  segs = []; ahead = null;
  setMuted(false);
  if (list.length) turn(list); else listen('Say something first · Primero diga algo');
}
function keepTalking() {
  if (!current) return;
  const { ctrl, list } = current;
  current = null; ctrl.abort();
  segs = [...list];
  // The last stretch may have been cut off mid-sentence: it can still grow.
  if (detector.held) { ahead = segs.pop(); ahead.failed ? ahead = null : ahead.reopened = true; }
  detector.resume();
  deafUntil = performance.now() + 300;
  listen('Go on, then press Translate · Siga y luego toque Traducir');
}
function startOver() {
  stopTurn(); clearWords();
  detector?.reset();
  deafUntil = performance.now() + 300;
  if (stream) listen(); else { sleep(); wakeUp(); }
}

function clearWords() { $('translation').textContent = $('heard').textContent = ''; $('words').classList.remove('long'); $('words').hidden = true; }
// A translation that is still coming in.
const previewed = [];
function dropPreview() { previewed.splice(0).forEach(n => n.remove()); }
function preview({ language, text }) {
  const to = language === 'en' ? 'es' : 'en', box = $('translation'), span = document.createElement('span');
  if (!shownPart()) languages(language, to);
  span.textContent = (shownPart() ? ' ' : '') + text;
  box.append(span); previewed.push(span);
  $('words').classList.toggle('long', box.textContent.length > 110);
}
function languages(from, to) {
  document.body.dataset.to = $('translation').lang = to;
  $('heard').lang = from;
  const name = { en: 'English', es: 'Español' };
  $('fromname').textContent = name[from]; $('toname').textContent = name[to];
  $('words').hidden = false;
}
const shownPart = () => $('translation').textContent.length > 0;
function showWords(seg) {
  const { data } = seg;
  if (!data) return; // nothing was said in it
  const add = (el, text) => {
    const span = document.createElement('span');
    span.textContent = text;
    el.append(el.childNodes.length ? ' ' : '', span);
    return span;
  };
  languages(data.language, data.to);
  seg.spans = [add($('heard'), data.heard), add($('translation'), data.translation)];
  $('words').classList.toggle('long', Math.max($('translation').textContent.length, $('heard').textContent.length) > 110);
}
// In a long translation, scroll along to what is being said.
function follow(seg) {
  for (const span of seg?.spans || []) {
    const box = span.closest('section');
    box.scrollTo({ top: box.scrollTop + span.getBoundingClientRect().top - box.getBoundingClientRect().top - 40, behavior: 'smooth' });
  }
}

// Shown on the Voice screen, to tell which part is slow on a given phone.
function timing(total, list) {
  const s = ms => (ms / 1000).toFixed(1), seg = list[0];
  lastTime = `${s(total)} s · Google ${s(seg.google)} · voice ${voiceCost().toFixed(2)} ×${voice.threads}`;
  store.set('timing', `Last translation: voice began ${s(total)} s after Translate was pressed. Google took ${s(seg.google)} s (${(seg.model || '?').replace('gemini-', '')}).`);
}
let lastTime = '';

async function turn(list) {
  const ctrl = new AbortController(), { signal } = ctrl, mine = current = { ctrl, list }, pressed = performance.now();
  show('thinking');
  let status, hint, failure;
  try {
    clearWords();
    // The words appear as soon as they come in, without waiting for the voice.
    const heard = [];
    let begun = false, waiting = false, shown = 0;
    list.forEach(seg => seg.hurry?.());
    const reveal = () => {
      if (signal.aborted) return;
      dropPreview();
      for (; shown < list.length && list[shown].done; shown++) showWords(list[shown]);
      if (list[shown]?.partial && !list[shown].done) preview(list[shown].partial);
      if (state === 'thinking' && shownPart()) show('speaking', waiting ? 'Getting the voice ready · Preparando la voz' : undefined);
    };
    list.forEach(seg => { seg.onpartial = reveal; });
    list.forEach(seg => seg.result.catch(() => {}).then(() => { seg.done = true; reveal(); }));
    reveal();
    const spoken = await say(async i => {
      if (i >= list.length) return undefined;
      let data = null;
      try { data = await Promise.race([list[i].result, list[i].voiced.then(() => true)]); } catch (e) { failure = e; }
      if (signal.aborted || !data) return null;
      heard.push(list[i]);
      return list[i];
    }, signal, i => {
      if (signal.aborted) return;
      if (!begun || waiting) { begun = true; timing(performance.now() - pressed, list); }
      if (waiting) { waiting = false; if (state === 'speaking') show('speaking'); }
      reveal(); follow(list[i]);
    }, () => { if (!signal.aborted) { begun = waiting = true; reveal(); } });
    if (signal.aborted) return;
    await Promise.all(list.map(s => s.result.catch(e => { failure = e; })));
    if (signal.aborted) return;
    begun = true; await null; reveal();
    if (failure) throw failure;
    if (!heard.length) { startOver(); return listen('Didn’t catch that, say it again · No entendí, repita por favor'); }
    if (!spoken) hint = 'No sound? Press Play again · ¿Sin sonido? Toque Repetir';
    else if (list.some(s => s.unclear)) hint = 'One part was not clear · Una parte no se entendió';
  } catch (e) {
    if (signal.aborted) return;
    if (e.badKey) { close(); return setup('Google did not accept that key · Google no aceptó esa clave'); }
    status = e.status === 429 ? 'Google’s usage limit was reached · Se alcanzó el límite de Google'
      : !navigator.onLine ? 'No internet connection · Sin conexión a internet'
      : shownPart() ? 'Part of it is missing · Falta una parte' : 'Translation failed · No se pudo traducir';
    hint = 'Nothing you said is lost · No se perdió nada de lo que dijo';
  }
  if (current !== mine) return;
  show(failure || status ? 'failed' : 'done', status, hint);
  $('time').textContent = lastTime;
}

// ---------- Voice ----------
// next(i) resolves to the i-th stretch, null to skip it, undefined at the end.
async function say(next, signal, onstart, onwait) {
  let from = 0, heard = false;
  // The voice is on the phone, just not started yet: wait for it. (During the very
  // first download the phone's own voice has to do.)
  for (let tries = 0; tries < 3 && !signal.aborted; tries++) {
    if (voice.state !== 'ready' && voice.state !== 'failed' && (voice.saved || voice.state === 'building')) {
      const slow = setTimeout(onwait, 700);
      await Promise.race([voice.ready, new Promise(r => { setTimeout(r, 60000); signal.addEventListener('abort', r, { once: true }); })]);
      clearTimeout(slow);
    }
    if (signal.aborted) return true;
    if (voice.state !== 'ready') break;
    const start = from;
    const result = await playAll(async i => {
      const seg = await next(start + i);
      if (seg && (!seg.speech || seg.speech.list.some(({ p }) => p.failed))) {
        await seg.result.catch(() => {});
        if (!seg.data) return null;
        seg.speech = prepare(seg.data.to); seg.speech.add(seg.data.text);
      }
      return seg && seg.speech;
    }, ctx, signal, i => onstart(start + i));
    heard ||= result.heard;
    if (result.broken < 0) return result.heard;
    from += result.broken; // the voice had to be restarted: go on from there
  }
  for (let i = from, seg; !signal.aborted && (seg = await next(i)) !== undefined; i++) {
    if (seg) await seg.result.catch(() => {});
    if (!seg?.data) continue;
    onstart(i);
    heard = await sayOnDevice(seg.data.text, seg.data.to, signal);
  }
  return heard;
}

function sayOnDevice(text, lang, signal) {
  const synth = window.speechSynthesis;
  if (!synth) return false;
  return new Promise(resolve => {
    const voices = synth.getVoices().filter(v => v.lang.toLowerCase().startsWith(lang));
    if (synth.getVoices().length && !voices.length) return resolve(false);
    const want = lang === 'es' ? ['es-MX', 'es-US'] : ['en-US'];
    const u = new SpeechSynthesisUtterance(text);
    // Best-sounding female voice that the phone has.
    const score = v => (/premium|enhanced|natural|google/i.test(v.name) ? 4 : 0)
      + (/paulina|m[oó]nica|marisol|ang[eé]lica|samantha|ava|allison|zoe|female/i.test(v.name) ? 2 : 0)
      + (want.includes(v.lang.replace('_', '-')) ? 3 : 0);
    u.voice = voices.sort((a, b) => score(b) - score(a))[0] || null;
    u.lang = u.voice?.lang || want[0];
    let started = false;
    const done = ok => { clearTimeout(notStarted); clearTimeout(stuck); resolve(ok); };
    const notStarted = setTimeout(() => { if (!started) { synth.cancel(); done(false); } }, 2000);
    const stuck = setTimeout(() => { synth.cancel(); done(true); }, 8000 + text.length * 150);
    u.onstart = () => { started = true; };
    u.onend = () => done(true);
    u.onerror = () => done(started);
    signal.addEventListener('abort', () => { synth.cancel(); done(true); });
    say.utterance = u; // keep a reference: some browsers drop onend otherwise
    synth.speak(u);
  });
}

// ---------- Taps ----------
// iPhones trust sound more when it begins with a tap.
function wakeSound() {
  if (!ctx) return;
  ctx.resume().catch(() => {});
  const s = ctx.createBufferSource();
  s.buffer = ctx.createBuffer(1, 1, ctx.sampleRate); s.connect(ctx.destination); s.start();
}
// The phone's own voice also needs a tap once, but unlocking it can cut off other
// sound, so only if it is going to be used.
document.addEventListener('click', () => {
  if (deviceVoice || !window.speechSynthesis || voice.state === 'ready' || voice.state === 'building' || voice.saved) return;
  deviceVoice = true;
  if (state !== 'speaking') speechSynthesis.speak(new SpeechSynthesisUtterance(''));
}, true);

// Mute: a break in listening. What was said so far is kept.
function setMuted(on) {
  muted = on;
  $('mute').setAttribute('aria-pressed', on);
  on ? label('mute', 'Unmute', 'Activar') : label('mute', 'Mute', 'Silenciar');
  document.body.classList.toggle('muted', on);
}
$('mute').onclick = () => { setMuted(!muted); listen(); };

// A second tap on the same spot right after a press must not hit the next button.
let pressedAt = 0;
for (const [id, act] of [['translate', translateNow], ['more', keepTalking], ['again', startOver], ['replay', () => { if (current) turn(current.list); }]]) {
  $(id).onclick = () => {
    if (performance.now() - pressedAt < 500) return;
    pressedAt = performance.now();
    wakeSound();
    act();
  };
}
$('app').addEventListener('click', () => { if (state === 'stopped') { ctx?.resume(); open(); } });

// Leaving the app stops the mic completely. Coming back starts everything afresh:
// after an interruption, an iPhone's old mic and audio often stay silent for good.
// keep: only the mic is being restarted, so hold on to what was said.
function sleep(keep) {
  session++;
  if (keep && state === 'listening') {
    const samples = detector?.take();
    if (ahead) segs.push(ahead); else if (samples) segs.push(begin(samples, segs));
    ahead = null;
  }
  close(keep);
  ctx?.close().catch(() => {}); ctx = null;
}
let waking;
function wakeUp(tries = 3) {
  clearTimeout(waking);
  if (document.hidden || !$('setup').hidden || stream) return;
  if (!opening) open();
  // The phone may not hand over the mic in the very first moment.
  if (tries) waking = setTimeout(() => { if (!stream) wakeUp(tries - 1); }, 700);
}
// While listening, sound must keep arriving. If the mic has gone dead (nothing at
// all, or pure zeros ever since it was opened), start it again.
let restarts = 0;
setInterval(() => {
  if (state !== 'listening' || document.hidden || !stream) return;
  const now = performance.now(), silent = now - heardMic > 2500, zeros = !alive && !muted && now - opened > 3000;
  if (alive && !silent) restarts = 0;
  if (!silent && !zeros) return;
  if (restarts++ < 2) { sleep(true); wakeUp(); }
  else if (silent) { sleep(true); show('stopped'); }
}, 1000);
addEventListener('pageshow', e => { if (e.persisted) { sleep(); wakeUp(); } });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkVoice();
  if (document.hidden) {
    // Whatever was said and not yet fully translated is still there on return.
    if (['thinking', 'speaking', 'failed'].includes(state) && current) {
      const { ctrl, list } = current;
      current = null; ctrl.abort();
      segs = list.map((s, i) => s.failed ? begin(s.samples, list.slice(0, i)) : s);
      state = 'listening'; detector.reset();
    }
    sleep(state === 'listening' && hasSpeech());
    clearWords(); setMuted(false);
  } else wakeUp();
});

// ---------- Settings: voice and key ----------
function setup(message = '') {
  $('app').hidden = $('keybtn').hidden = true;
  $('setup').hidden = false;
  $('setup').classList.toggle('new', !key || !!message);
  $('keyerr').textContent = message;
  const status = { ready: `ready, speed ${voiceCost().toFixed(2)}, ${voice.threads} core${voice.threads > 1 ? 's' : ''}`, downloading: `still downloading, ${voice.progress}%`, building: 'starting up', failed: 'could not load' };
  $('speed').textContent = `Speed check. Voice: ${status[voice.state] || voice.state}. ${store.get('timing')}`;
}
$('keybtn').onclick = () => { close(); clearWords(); show('stopped'); setup(); };

voice.id = VOICES.some(([id]) => String(id) === store.get('voice')) ? +store.get('voice') : VOICES[0][0];
let sample;
for (const [id, name] of VOICES) {
  const b = document.createElement('button');
  b.type = 'button'; b.textContent = name; b.setAttribute('aria-pressed', id === voice.id);
  b.onclick = async () => {
    voice.id = id; store.set('voice', id);
    for (const o of $('voices').children) o.setAttribute('aria-pressed', o === b);
    sample?.abort(); sample = new AbortController();
    ctx ||= new AudioContext(); ctx.resume();
    if (voice.state !== 'ready') { $('voicenote').textContent = voice.state === 'failed' ? 'The voice could not load on this phone · No se pudo cargar la voz en este teléfono' : 'The voice is still loading, try again in a moment · La voz se está cargando, intente en un momento'; return; }
    $('voicenote').textContent = '';
    const { signal } = sample;
    const es = prepare('es'), en = prepare('en');
    es.add('¡Hola, buenos días! ¿Cómo se siente hoy?'); en.add('Hi there! It’s so nice to see you today.');
    signal.addEventListener('abort', () => { es.stop(); en.stop(); });
    playAll(async i => [es, en][i], ctx, signal);
  };
  $('voices').append(b);
}
$('setup').onsubmit = async e => {
  e.preventDefault();
  sample?.abort();
  if (key && !$('key').value.trim() && !$('setup').classList.contains('new')) {
    $('setup').hidden = true; $('app').hidden = $('keybtn').hidden = false;
    return open();
  }
  const next = $('key').value.trim() || key, button = e.target.querySelector('#go');
  button.disabled = true; $('keyerr').textContent = 'Checking… · Comprobando…';
  try {
    models = await findModels(next);
    key = next; store.set('key', key); store.set('models', models.join());
    $('key').value = '';
    $('setup').hidden = true; $('app').hidden = $('keybtn').hidden = false;
    open();
  } catch (err) {
    $('keyerr').textContent = err.badKey ? 'Google did not accept that key · Google no aceptó esa clave' : 'Could not reach Google, check your connection · No se pudo conectar con Google, revise su conexión';
  } finally { button.disabled = false; }
};

if ('serviceWorker' in navigator) {
  const worker = navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
  worker.catch(() => {});
  document.addEventListener('visibilitychange', () => { if (!document.hidden) worker.then(w => w.update()).catch(() => {}); });
}
open();
if (key) findModels(key).then(m => { models = m; store.set('models', m.join()); }, () => {});

// If starting the voice ever crashes this phone, don't get stuck crashing: after
// four failed starts in a row, use the phone's voice instead this once.
let crashes = +store.get('voiceStarts') || 0;
if (crashes < 4) {
  const update = voice.onchange;
  voice.onchange = () => {
    if (voice.state === 'building') store.set('voiceStarts', crashes + 1);
    if (voice.state === 'ready' || voice.state === 'failed') store.set('voiceStarts', 0);
    update();
  };
  // Being closed while starting is not a crash.
  const left = () => { if (voice.state === 'building') store.set('voiceStarts', crashes); };
  addEventListener('pagehide', left);
  document.addEventListener('visibilitychange', () => { if (document.hidden) left(); });
  navigator.storage?.persist?.().catch(() => {});
  loadVoice(crashes ? 1 : undefined); // crashed last time: try the gentler way
} else { voice.state = 'failed'; store.set('voiceStarts', 2); } // and try again next time
