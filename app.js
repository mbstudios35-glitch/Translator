import { Detector } from './detector.js';
import { translate, findModels, DEFAULT_MODELS } from './gemini.js';
import { voice, VOICES, loadVoice, prepare } from './voice.js';

const $ = id => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode: key lasts until the app closes */ } },
};

let key = store.get('key'), models = store.get('models').split(',').filter(Boolean);
if (!models.length) models = DEFAULT_MODELS;
let state = 'starting', ctx, stream, source, detector, ahead, current, wake, opening = false;
let deviceVoice = false; // phones only allow their built-in voice after a tap

const STATUS = {
  starting: 'Starting…', listening: 'Listening · Escuchando', thinking: 'Translating · Traduciendo',
  speaking: '', stopped: 'Paused · En pausa',
};
function show(next, status, hint = '') {
  state = document.body.dataset.state = next;
  $('status').textContent = status ?? STATUS[next];
  $('hint').textContent = hint || (next === 'listening' ? voiceNote() : '');
  $('orb').style.setProperty('--level', 1);
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.body).getPropertyValue('--bg').trim();
}

function voiceNote() {
  if (voice.state === 'downloading') return voice.progress ? `Getting the voice, one time only: ${voice.progress}%` : '';
  return voice.state === 'failed' ? 'The voice could not load. Using the phone’s voice.' : '';
}
voice.onchange = () => { if (state === 'listening' && !detector?.talking) $('hint').textContent = voiceNote(); };

function listen(status, hint) {
  detector?.release();
  show('listening', status, hint);
}

// ---------- Microphone ----------
async function open() {
  if (!key) return setup();
  if (opening || stream) return;
  opening = true;
  show('starting');
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'play-and-record';
    stream = await navigator.mediaDevices.getUserMedia({
      // Echo cancelling makes phones play everything at phone-call quality, so it stays off.
      audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: false },
    });
    if (document.hidden) return close();
    ctx ||= new AudioContext();
    await (ctx.micReady ||= ctx.audioWorklet.addModule('mic-worklet.js'));
    // Allowed without a tap while the mic is live; never wait forever for it.
    await Promise.race([ctx.resume(), new Promise(r => setTimeout(r, 1500))]);
    if (ctx.state !== 'running') { close(); return show('stopped', 'Tap to start · Toca para empezar'); }
    if (!stream) return;

    detector = new Detector(ctx.sampleRate, handlers);
    const node = new AudioWorkletNode(ctx, 'mic', { numberOfOutputs: 0 });
    node.port.onmessage = ({ data }) => {
      if (!['listening', 'thinking', 'speaking'].includes(state)) return;
      const rms = detector.push(data, state === 'speaking' ? guard() : 0);
      if (state === 'speaking') learn(rms);
      if (state === 'listening') $('orb').style.setProperty('--level', 1 + Math.min(0.7, rms * 6));
    };
    source = ctx.createMediaStreamSource(stream);
    source.connect(node);
    stream.getAudioTracks()[0].onended = () => { close(); show('stopped', 'Tap to start · Toca para empezar'); };
    listen();
    navigator.wakeLock?.request('screen').then(w => { wake = w; }, () => {});
  } catch (e) {
    close();
    if (e.name === 'NotAllowedError') show('stopped', 'Microphone is off', 'Allow the microphone for this app, then tap.');
    else show('stopped', 'Could not open the microphone', 'Tap to try again.');
  } finally { opening = false; }
}

function close() {
  cancelAhead(); current?.abort(); current = null;
  window.speechSynthesis?.cancel();
  stream?.getTracks().forEach(t => { t.onended = null; t.stop(); });
  source?.disconnect(); wake?.release().catch(() => {});
  stream = source = wake = null;
}

// ---------- One turn: hear, translate, speak ----------
function begin(samples) {
  const ctrl = new AbortController();
  const t = { ctrl, result: translate(key, models, samples, ctx.sampleRate, ctrl.signal) };
  t.result.then(r => { // start making the speech while still waiting out the silence
    if (ctrl.signal.aborted || voice.state !== 'ready' || !r.translation || r.language === 'none') return;
    t.speech = prepare(r.spoken || r.translation, r.language === 'en' ? 'es' : 'en');
    ctrl.signal.addEventListener('abort', t.speech.stop);
  }, () => {}); // errors are handled in turn(), or irrelevant once cancelled
  return t;
}

// The mic stays on while the app talks, so it can tell when someone keeps going.
// To avoid hearing itself, it learns how much of its own voice comes back in
// (0 = not learned yet, so nothing can interrupt the very first translation).
let echo = 0, seen = [], recent = [], replaying = false, last = null;
const wave = new Float32Array(2048);
function guard() {
  let level = 0;
  if (voice.out) { voice.out.getFloatTimeDomainData(wave); level = Math.sqrt(wave.reduce((n, v) => n + v * v, 0) / wave.length); }
  recent.push(level);
  if (recent.length > 18) recent.shift(); // about 400 ms, to cover the sound's travel time
  return replaying || !echo ? Infinity : Math.max(0.012, Math.max(...recent) * echo * 2);
}
function learn(rms) { const out = Math.max(...recent); if (out > 0.02) seen.push(rms / out); }
function learned() {
  if (seen.length < 20) return;
  const high = seen.sort((a, b) => a - b)[Math.floor(seen.length * 0.97)];
  echo = echo ? (echo + high) / 2 : Math.max(high, 1e-4);
}
const words = s => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9 ]/g, '').split(' ').filter(Boolean);
function heardItself(transcript) {
  if (!last) return false;
  const own = new Set(words(last.text)), got = words(transcript);
  return got.length > 0 && got.filter(w => own.has(w)).length / got.length > 0.7;
}

function cancelAhead() { ahead?.ctrl.abort(); ahead = null; }

let continuing = false;
const handlers = {
  start(continued) {
    // Still talking: go quiet, drop that translation, and wait for them to finish.
    if (continued && current) { const c = current; current = null; c.abort(); show('listening'); }
    continuing = continued;
    $('translation').textContent = $('heard').textContent = ''; $('hint').textContent = ''; $('status').textContent = STATUS.listening;
  },
  pause(samples) { ahead = begin(samples); }, // head start; dropped if they keep talking
  resume: cancelAhead,
  cancel: cancelAhead,
  end(samples) { const t = ahead || begin(samples); ahead = null; t.continued = continuing; continuing = false; turn(t); },
};

async function turn(t) {
  const { ctrl, result } = t;
  current = ctrl;
  show('thinking');
  let status, hint;
  try {
    const { language, transcript, translation, spoken: said } = await result;
    if (ctrl.signal.aborted) return;
    if (t.continued && last && language === last.to && heardItself(transcript)) {
      // It was only the app's own voice: be less sensitive and say it again in full.
      echo *= 1.7; replaying = true; seen = [];
      $('translation').textContent = last.translation; $('heard').textContent = last.heard;
      show('speaking', last.to === 'es' ? 'Español' : 'English', 'Tap to skip · Toca para saltar');
      t.speech?.stop(); t.speech = null;
      await say(t, last.text, last.to, ctrl.signal);
    } else if ((language === 'en' || language === 'es') && translation) {
      const to = language === 'en' ? 'es' : 'en';
      document.body.dataset.to = $('translation').lang = to;
      $('heard').lang = language;
      $('translation').textContent = translation;
      $('heard').textContent = transcript;
      show('speaking', to === 'es' ? 'Español' : 'English', 'Tap to skip · Toca para saltar');
      last = { text: said || translation, to, translation, heard: transcript };
      seen = [];
      const spoken = await say(t, last.text, to, ctrl.signal);
      if (spoken && !ctrl.signal.aborted) learned();
      if (!spoken) hint = 'Tap the screen once to turn on the voice.';
    } else { status = "Didn't catch that · No entendí"; }
  } catch (e) {
    if (ctrl.signal.aborted) return;
    if (e.badKey) { close(); return setup('Google did not accept that key. Check it and try again.'); }
    status = e.status === 429 ? 'Google’s usage limit was reached' : navigator.onLine ? 'Translation failed' : 'No internet connection';
    hint = e.status === 429 ? 'Wait a minute, then speak again.' : 'Please say it again.';
  }
  replaying = false;
  if (current !== ctrl) return;
  current = null;
  listen(status, hint);
}

// ---------- Voice ----------
async function say(t, text, lang, signal) {
  // Saved on the phone and just starting up: worth a short wait to keep one voice.
  if (voice.state === 'building') await Promise.race([voice.ready, new Promise(r => setTimeout(r, 15000))]);
  if (signal.aborted) return true;
  if (voice.state === 'ready') {
    t.speech ||= prepare(text, lang);
    if (await t.speech.play(ctx, signal) || signal.aborted) return true;
  }
  return sayOnDevice(text, lang, signal); // only until the real voice has downloaded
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
document.addEventListener('click', () => {
  if (deviceVoice || !window.speechSynthesis) return;
  deviceVoice = true;
  if (state !== 'speaking') speechSynthesis.speak(new SpeechSynthesisUtterance('')); // unlocks the voice on iPhone
}, true);

$('app').addEventListener('click', () => {
  if (state === 'stopped') { ctx?.resume(); open(); }
  else if (state === 'listening') detector.finish(); // done talking: don't wait for the silence
  else if (state === 'speaking') { const c = current; current = null; c?.abort(); listen(); }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) close(); // never listen in the background
  else if ($('setup').hidden) open();
});

// ---------- Settings: voice and key ----------
function setup(message = '') {
  $('app').hidden = $('keybtn').hidden = true;
  $('setup').hidden = false;
  $('setup').classList.toggle('new', !key || !!message);
  $('keyerr').textContent = message;
}
$('keybtn').onclick = () => { close(); show('stopped'); setup(); };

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
    if (voice.state !== 'ready') { $('voicenote').textContent = voice.state === 'failed' ? 'The voice could not load on this phone.' : 'The voice is still loading. Try again in a moment.'; return; }
    $('voicenote').textContent = '';
    const { signal } = sample;
    const es = prepare('¡Hola, buenos días! ¿Cómo se siente hoy?', 'es'), en = prepare('Hi there! It’s so nice to see you today.', 'en');
    signal.addEventListener('abort', () => { es.stop(); en.stop(); });
    if (await es.play(ctx, signal) && !signal.aborted) await en.play(ctx, signal);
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
  button.disabled = true; $('keyerr').textContent = 'Checking…';
  try {
    models = await findModels(next);
    key = next; store.set('key', key); store.set('models', models.join());
    $('key').value = '';
    $('setup').hidden = true; $('app').hidden = $('keybtn').hidden = false;
    open();
  } catch (err) {
    $('keyerr').textContent = err.badKey ? 'Google did not accept that key.' : 'Could not reach Google. Check your connection.';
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
// two failed starts in a row, use the phone's voice instead.
const crashes = +store.get('voiceStarts') || 0;
if (crashes < 2) {
  const update = voice.onchange;
  voice.onchange = () => {
    if (voice.state === 'building') store.set('voiceStarts', crashes + 1);
    if (voice.state === 'ready' || voice.state === 'failed') store.set('voiceStarts', 0);
    update();
  };
  addEventListener('pagehide', () => { if (voice.state === 'building') store.set('voiceStarts', crashes); });
  navigator.storage?.persist?.().catch(() => {});
  loadVoice();
} else voice.state = 'failed';
