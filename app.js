import { Detector } from './detector.js';
import { translate, findVoiceModel, speech } from './gemini.js';

const $ = id => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode: key lasts until the app closes */ } },
};

let key = store.get('key'), voiceModel = store.get('voiceModel');
let state = 'starting', ctx, stream, source, detector, ahead, current, wake, opening = false;
let deviceVoice = false; // phones only allow their built-in voice after a tap

const STATUS = {
  starting: 'Starting…', listening: 'Listening · Escuchando', thinking: 'Translating · Traduciendo',
  speaking: '', stopped: 'Paused · En pausa',
};
function show(next, status, hint = '') {
  state = document.body.dataset.state = next;
  $('status').textContent = status ?? STATUS[next];
  $('hint').textContent = hint;
  $('orb').style.setProperty('--level', 1);
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.body).getPropertyValue('--bg').trim();
}

function listen(status, hint) {
  detector?.reset();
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
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (document.hidden) return close();
    if (!ctx) {
      ctx = new AudioContext();
      await ctx.audioWorklet.addModule('mic-worklet.js');
    }
    // Allowed without a tap while the mic is live; never wait forever for it.
    await Promise.race([ctx.resume(), new Promise(r => setTimeout(r, 1500))]);
    if (ctx.state !== 'running') { close(); return show('stopped', 'Tap to start · Toca para empezar'); }
    if (!stream) return;

    detector = new Detector(ctx.sampleRate, handlers);
    const node = new AudioWorkletNode(ctx, 'mic', { numberOfOutputs: 0 });
    node.port.onmessage = ({ data }) => {
      if (state !== 'listening') return;
      const rms = detector.push(data);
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
  const result = translate(key, samples, ctx.sampleRate, ctrl.signal);
  result.catch(() => {}); // handled in turn(), or irrelevant once cancelled
  return { ctrl, result };
}
function cancelAhead() { ahead?.ctrl.abort(); ahead = null; }

const handlers = {
  start() { $('translation').textContent = $('heard').textContent = ''; $('hint').textContent = ''; $('status').textContent = STATUS.listening; },
  pause(samples) { ahead = begin(samples); }, // head start; dropped if they keep talking
  resume: cancelAhead,
  cancel: cancelAhead,
  end(samples) { const t = ahead || begin(samples); ahead = null; turn(t); },
};

async function turn({ ctrl, result }) {
  current = ctrl;
  show('thinking');
  let status, hint;
  try {
    const { language, transcript, translation } = await result;
    if (ctrl.signal.aborted) return;
    if ((language === 'en' || language === 'es') && translation) {
      const to = language === 'en' ? 'es' : 'en';
      document.body.dataset.to = $('translation').lang = to;
      $('heard').lang = language;
      $('translation').textContent = translation;
      $('heard').textContent = transcript;
      show('speaking', to === 'es' ? 'Español' : 'English', 'Tap to skip · Toca para saltar');
      const spoken = await say(translation, to, ctrl.signal);
      if (!spoken) hint = 'Tap the screen once to turn on the voice.';
    } else { status = "Didn't catch that · No entendí"; }
  } catch (e) {
    if (ctrl.signal.aborted) return;
    if (e.badKey) { close(); return setup('Google did not accept that key. Check it and try again.'); }
    status = e.status === 429 ? 'Google’s usage limit was reached' : navigator.onLine ? 'Translation failed' : 'No internet connection';
    hint = e.status === 429 ? 'Wait a minute, then speak again.' : 'Please say it again.';
  }
  if (current !== ctrl) return;
  current = null;
  listen(status, hint);
}

// ---------- Voice ----------
async function say(text, lang, signal) {
  // The phone's own voice is instant and has no quota, so it goes first once allowed.
  if (deviceVoice && await sayOnDevice(text, lang, signal)) return true;
  if (signal.aborted) return true;
  if (await sayOnline(text, lang, signal)) return true;
  return signal.aborted || sayOnDevice(text, lang, signal);
}

function sayOnDevice(text, lang, signal) {
  const synth = window.speechSynthesis;
  if (!synth) return false;
  return new Promise(resolve => {
    const voices = synth.getVoices().filter(v => v.lang.toLowerCase().startsWith(lang));
    if (synth.getVoices().length && !voices.length) return resolve(false);
    const want = lang === 'es' ? ['es-MX', 'es-US'] : ['en-US'];
    const u = new SpeechSynthesisUtterance(text);
    u.voice = voices.find(v => want.includes(v.lang.replace('_', '-'))) || voices[0] || null;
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

async function sayOnline(text, lang, signal) {
  if (!voiceModel) return false;
  const inner = new AbortController(), playing = new Set();
  const stop = () => { inner.abort(); playing.forEach(s => { try { s.stop(); } catch { /* already ended */ } }); };
  signal.addEventListener('abort', stop);
  const slow = setTimeout(() => inner.abort(), 10000);
  let at = 0, ended = Promise.resolve();
  try {
    await speech(key, voiceModel, text, lang, inner.signal, (samples, rate) => {
      if (signal.aborted || !samples.length) return;
      clearTimeout(slow);
      const buf = ctx.createBuffer(1, samples.length, rate);
      buf.copyToChannel(samples, 0);
      const s = ctx.createBufferSource();
      s.buffer = buf; s.connect(ctx.destination);
      at = Math.max(at, ctx.currentTime + 0.05);
      s.start(at); at += buf.duration;
      playing.add(s);
      ended = new Promise(r => { s.onended = r; });
    });
  } catch { /* fall through: anything already queued still plays */ }
  clearTimeout(slow);
  if (!playing.size) return false;
  await Promise.race([ended, new Promise(r => setTimeout(r, Math.max(0, at - ctx.currentTime) * 1000 + 1000))]);
  return true;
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

// ---------- One-time key ----------
function setup(message = '') {
  $('app').hidden = $('keybtn').hidden = true;
  $('setup').hidden = false;
  $('keyerr').textContent = message;
}
$('keybtn').onclick = () => { close(); show('stopped'); setup(); };
$('setup').onsubmit = async e => {
  e.preventDefault();
  const next = $('key').value.trim() || key, button = e.target.querySelector('button');
  button.disabled = true; $('keyerr').textContent = 'Checking…';
  try {
    voiceModel = await findVoiceModel(next);
    key = next; store.set('key', key); store.set('voiceModel', voiceModel);
    $('key').value = '';
    $('setup').hidden = true; $('app').hidden = $('keybtn').hidden = false;
    open();
  } catch (err) {
    $('keyerr').textContent = err.badKey ? 'Google did not accept that key.' : 'Could not reach Google. Check your connection.';
  } finally { button.disabled = false; }
};

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
open();
if (key) findVoiceModel(key).then(m => { voiceModel = m; store.set('voiceModel', m); }, () => {});
