import { Detector } from './detector.js';
import { Echo } from './echo.js';
import { translate, warm, findModels, DEFAULT_MODELS } from './gemini.js';
import { voice, VOICES, loadVoice, checkVoice, voiceCost, prepare, playAll, output, sentences } from './voice.js';

const $ = id => document.getElementById(id);
const store = {
  get(k) { try { return localStorage.getItem(k) || ''; } catch { return ''; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode: key lasts until the app closes */ } },
};

let key = store.get('key'), models = store.get('models').split(',').filter(Boolean);
if (!models.length) models = DEFAULT_MODELS;
let state = 'starting', ctx, stream, source, detector, wake, opening = false, muted = false, heardMic = 0, opened = 0, alive = false, session = 0;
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
  show('listening', status || (muted ? 'Muted · Silenciado' : undefined), hint);
}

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
    if (ctx.state !== 'running') { close(); return show('stopped', 'Tap to start · Toca para empezar'); }
    if (!stream) return;

    detector = new Detector(ctx.sampleRate, handlers);
    echo = new Echo(ctx.sampleRate, savedEcho());
    const node = new AudioWorkletNode(ctx, 'mic', { numberOfInputs: 2, numberOfOutputs: 0 });
    output(ctx).connect(node, 0, 1);
    node.port.onmessage = ({ data: { mic, own } }) => {
      heardMic = performance.now();
      alive ||= mic.some(v => v !== 0);
      if (muted || document.hidden) return;
      if (!['listening', 'thinking', 'speaking'].includes(state)) return;
      let rms = 0;
      for (const v of mic) rms += v * v;
      rms = Math.sqrt(rms / mic.length);
      const person = echo.push(mic, own, rms, !detector.talking);
      detector.push(mic, deviceTalking ? 0 : person);
      if (state === 'listening') $('orb').style.setProperty('--level', 1 + Math.min(0.7, rms * 6));
    };
    source = ctx.createMediaStreamSource(stream);
    source.connect(node);
    heardMic = opened = performance.now(); alive = false;
    stream.getAudioTracks()[0].onended = () => { sleep(); wakeUp(); }; // a phone call, for example
    listen();
    navigator.wakeLock?.request('screen').then(w => { wake = w; }, () => {});
  } catch (e) {
    if (run !== session) return giveBack(); // left the app meanwhile
    close();
    if (e.name === 'NotAllowedError') show('stopped', 'Microphone is off', 'Allow the microphone for this app, then tap.');
    else show('stopped', 'Could not open the microphone', 'Tap to try again.');
  } finally { opening = false; }
}

function stopTurn() {
  dropAhead(); current?.ctrl.abort(); [...segs, ...(current?.list || [])].forEach(s => s.drop()); current = null; segs = [];
  window.speechSynthesis?.cancel();
}

function close() {
  stopTurn();
  stream?.getTracks().forEach(t => { t.onended = null; t.stop(); });
  source?.disconnect(); wake?.release().catch(() => {});
  stream = source = wake = null;
}

// ---------- One turn: hear, translate, speak ----------
// Someone's turn is a list of stretches ("segs"). Each is translated and voiced
// while they are still talking, so the start is ready the moment they stop.
// A stretch is settled once it is long enough and ended in a real pause, so that
// sentences are rarely split.
const settled = (seg, quietMs) => seg.seconds >= 10 || (seg.seconds >= 6 && quietMs >= 500);
let segs = [], ahead = null, current = null;

// Google allows so many requests a minute. Starting early at every little pause
// would use them up in a long talk, so from a certain point only pieces that will
// be kept are sent before the end.
let asks = [];
const busy = () => { asks = asks.filter(t => performance.now() - t < 60000); return asks.length >= 6; };

// How many seconds of it are actually speech.
function spokenSeconds(samples) {
  const n = 1024, levels = [];
  for (let i = 0; i + n <= samples.length; i += n) { let s = 0; for (let j = i; j < i + n; j++) s += samples[j] * samples[j]; levels.push(Math.sqrt(s / n)); }
  const top = [...levels].sort((a, b) => a - b)[Math.floor(levels.length * 0.9)] || 1;
  return levels.filter(l => l > top * 0.2).length * n / ctx.sampleRate;
}

function begin(samples, before) {
  asks.push(performance.now());
  const own = cutOff;
  const ctrl = new AbortController(), { signal } = ctrl;
  const seg = { samples, seconds: samples.length / ctx.sampleRate, speech: null, data: null, drop(redo) { ctrl.abort(); seg.speech?.stop(redo); seg.speech = null; } };
  const asked = performance.now();
  let said = '';
  const speak = (language, text) => {
    if (signal.aborted || voice.state !== 'ready') return;
    seg.speech ||= prepare(language === 'en' ? 'es' : 'en');
    seg.speech.add(text);
  };
  // What was said earlier in this turn, for context (whatever is known by now).
  const known = before.map(b => b.data).filter(Boolean).slice(-4);
  const context = known.length ? { heard: known.map(d => d.heard).join(' '), translation: known.map(d => d.translation).join(' ') } : null;
  // Voice the first sentence before the rest is known. Numbers wait for their
  // spelled-out form.
  const ask = (list = models) => translate(key, list, samples, ctx.sampleRate, signal, (language, text) => {
    if (said || !/[.!?]\s+\S/.test(text)) return;
    const [first, next] = sentences(text);
    if (!next || /[\d$€%°&+=@/]/.test(first)) return;
    said = first; speak(language, first);
  }, context, own);
  // Every piece matters: keep trying, waiting for the limit to pass if need be.
  const insist = async () => {
    const until = performance.now() + 75000;
    for (let pause = 400, bad = 0; ; pause = Math.min(8000, pause * 2)) {
      try { return await ask(); } catch (e) {
        const wait = Math.max(pause, e.status === 429 ? e.wait || 0 : 0);
        if (signal.aborted || e.badKey || performance.now() + wait > until || (e.status !== 429 && navigator.onLine && ++bad > 2)) throw e;
        if (current?.list.includes(seg) && state === 'thinking') $('hint').textContent = e.status === 429 ? 'Waiting for Google’s limit…' : 'Trying again…';
        await new Promise(r => setTimeout(r, wait));
        if (signal.aborted) throw e;
      }
    }
  };
  const length = spokenSeconds(samples);
  seg.result = insist().then(async r => {
    // Far too few words for that much talking: something was skipped. Ask another.
    const size = x => (x.transcript || '').length;
    if (length < 5 || size(r) > length * 4 || models.length < 2) return r;
    const other = await ask(models.filter(m => m !== r.model)).catch(() => r);
    return size(other) > size(r) ? other : r;
  }).then(r => {
    seg.google = performance.now() - asked; seg.model = r.model;
    if (!r.translation || (r.language !== 'en' && r.language !== 'es')) { seg.speech?.stop(); seg.speech = null; return null; }
    const text = (r.spoken || r.translation).trim();
    if (said && !text.startsWith(said)) { seg.speech?.stop(); seg.speech = null; said = ''; }
    const rest = text.slice(said.length).trim();
    if (rest) speak(r.language, rest);
    seg.data = { language: r.language, to: r.language === 'en' ? 'es' : 'en', text, translation: r.translation.trim(), heard: (r.transcript || '').trim() };
    return seg.data;
  });
  seg.result.catch(() => {}); // handled in turn(), or irrelevant once dropped
  return seg;
}

// The mic stays on while the app talks, so it can tell when someone keeps going.
// How this phone's speaker sounds in its own mic is remembered between visits.
let echo, last = null, cutOff = '', deviceTalking = false;
function savedEcho() { try { return JSON.parse(store.get('speaker')); } catch { return null; } }
function learned() {
  echo.extra = Math.max(0, echo.extra - 1);
  const s = echo.save();
  if (s) store.set('speaker', JSON.stringify(s));
}
const words = s => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9 ]/g, '').split(' ').filter(Boolean);
// Was the app interrupted by nothing, or by its own voice?
async function falseAlarm(list) {
  const fresh = list.filter(s => !last.list.includes(s));
  if (!last.list.every(s => s.data) || fresh.length !== 1) return false;
  let now;
  try { now = words((await fresh[0].result)?.heard || ''); } catch { return false; }
  // If the last piece was redone with more sound, only what was added counts.
  const before = last.list.filter(s => !list.includes(s)).flatMap(s => words(s.data.heard));
  const added = now.slice(before.length);
  return !added.length || ` ${words(last.text).join(' ')} `.includes(` ${added.join(' ')} `);
}

function dropAhead() { ahead?.drop(); ahead = null; }

let continuing = false;
const handlers = {
  start(continued) {
    warm(key);
    continuing = continued;
    cutOff = continued && last ? last.text : '';
    if (continued && current) {
      // Still talking: go quiet, and wait for them to finish.
      const { ctrl, list } = current;
      current = null; ctrl.abort(); show('listening');
      segs = list.slice(0, -1); ahead = list.at(-1);
    } else segs = [];
    clearWords(); $('hint').textContent = ''; $('status').textContent = STATUS.listening;
  },
  pause(samples) { if (samples.length / ctx.sampleRate >= 10 || !busy()) ahead = begin(samples, segs); },
  keep(quietMs) {
    if (ahead && settled(ahead, quietMs)) { segs.push(ahead); ahead = null; return true; }
    ahead?.drop(true); ahead = null; // it will be redone with what comes next
    return false;
  },
  end(samples) { const seg = ahead || begin(samples, segs); ahead = null; turn([...segs, seg]); },
  cancel() { dropAhead(); if (segs.length) turn([...segs]); return segs.length > 0; },
};

function clearWords() { $('translation').textContent = $('heard').textContent = ''; $('words').classList.remove('long'); $('words').hidden = true; }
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
  document.body.dataset.to = $('translation').lang = data.to;
  $('heard').lang = data.language;
  const name = { en: 'English', es: 'Español' };
  $('fromname').textContent = name[data.language]; $('toname').textContent = name[data.to];
  $('words').hidden = false;
  seg.spans = [add($('heard'), data.heard), add($('translation'), data.translation)];
  $('words').classList.toggle('long', $('translation').textContent.length > 110);
  if (state !== 'speaking') show('speaking', 'Speaking · Hablando', 'Tap to skip · Toca para saltar');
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
  store.set('timing', `Last translation: voice began ${s(total)} s after talking stopped. Google took ${s(seg.google)} s (${(seg.model || '?').replace('gemini-', '')}).`);
}

async function turn(list) {
  const ctrl = new AbortController(), { signal } = ctrl, mine = current = { ctrl, list };
  const continued = continuing, stopped = performance.now() - (muted ? 0 : detector.wait); continuing = false;
  show('thinking');
  let status, hint, failure;
  try {
    // Was that a false alarm, with nobody saying anything more? Then be more careful
    // for a while, and say it all again.
    if (continued && last) {
      const nothing = await falseAlarm(list);
      if (signal.aborted) return;
      if (nothing) {
        echo.extra = Math.min(9, echo.extra + 3);
        list.filter(s => !last.list.includes(s)).forEach(s => s.drop());
        list.splice(0, list.length, ...last.list);
      }
    }
    last = null;
    clearWords();
    // All the words appear at the moment the voice starts; any still being
    // translated are added as soon as they are known.
    const heard = [];
    let begun = false, shown = 0;
    const reveal = () => {
      if (signal.aborted || !begun) return;
      for (; shown < list.length && list[shown].done; shown++) showWords(list[shown]);
    };
    list.forEach(seg => seg.result.catch(() => {}).then(() => { seg.done = true; reveal(); }));
    const spoken = await say(async i => {
      if (i >= list.length) return undefined;
      let data = null;
      try { data = await list[i].result; } catch (e) { failure = e; }
      if (signal.aborted || !data) return null;
      heard.push(data);
      last = { to: data.to, text: heard.map(d => d.text).join(' '), heard: heard.map(d => d.heard).join(' '), list: [...list] };
      return list[i];
    }, signal, i => {
      if (signal.aborted) return;
      if (!begun) { begun = true; timing(performance.now() - stopped, list); }
      reveal(); follow(list[i]);
    });
    if (signal.aborted) return;
    begun = true; reveal();
    if (failure) throw failure;
    if (!heard.length) status = "Didn't catch that · No entendí";
    else if (spoken) learned();
    else hint = 'Tap the screen once to turn on the voice.';
  } catch (e) {
    if (signal.aborted) return;
    if (e.badKey) { close(); return setup('Google did not accept that key. Check it and try again.'); }
    status = e.status === 429 ? 'Google’s usage limit was reached' : shownPart() ? 'Part of it is missing' : navigator.onLine ? 'Translation failed' : 'No internet connection';
    hint = e.status === 429 ? 'Try again in a while.' : 'Please say it again.';
  }
  if (current !== mine) return;
  current = null;
  listen(status, hint);
}

// ---------- Voice ----------
// next(i) resolves to the i-th stretch, null to skip it, undefined at the end.
async function say(next, signal, onstart) {
  // Saved on the phone and just starting up: worth a short wait to keep one voice.
  if (voice.state === 'building') await Promise.race([voice.ready, new Promise(r => setTimeout(r, 15000))]);
  if (signal.aborted) return true;
  if (voice.state === 'ready') {
    return playAll(async i => {
      const seg = await next(i);
      if (seg && (!seg.speech || seg.speech.list.some(({ p }) => p.failed))) {
        seg.speech = prepare(seg.data.to); seg.speech.add(seg.data.text);
      }
      return seg && seg.speech;
    }, ctx, signal, onstart);
  }
  let heard = true; // the phone's own voice, only until the real one has downloaded
  for (let i = 0, seg; !signal.aborted && (seg = await next(i)) !== undefined; i++) {
    if (seg) onstart(i);
    if (seg) { deviceTalking = true; heard = await sayOnDevice(seg.data.text, seg.data.to, signal); deviceTalking = false; }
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
document.addEventListener('click', () => {
  if (deviceVoice || !window.speechSynthesis) return;
  deviceVoice = true;
  if (state !== 'speaking') speechSynthesis.speak(new SpeechSynthesisUtterance('')); // unlocks the voice on iPhone
}, true);

// Mute: whatever was just said is translated right away, and nothing else is
// heard until the button is pressed again.
function setMuted(on) {
  muted = on;
  $('mute').setAttribute('aria-pressed', muted);
  $('mute').querySelector('span').textContent = muted ? 'Unmute' : 'Mute';
  document.body.classList.toggle('muted', muted);
}
$('mute').onclick = e => {
  e.stopPropagation();
  setMuted(!muted);
  if (state !== 'listening') return;
  if (muted && detector.talking) detector.finish();
  if (state === 'listening') { if (!muted) detector.reset(); listen(); }
};

$('app').addEventListener('click', () => {
  if (state === 'stopped') { ctx?.resume(); open(); }
  else if (state === 'listening' && !muted) detector.finish(); // done talking: don't wait for the silence
  else if (state === 'speaking') { const c = current; current = null; c?.ctrl.abort(); c?.list.forEach(s => s.drop()); listen(); }
});

// Leaving the app stops the mic completely. Coming back starts everything afresh:
// after an interruption, an iPhone's old mic and audio often stay silent for good.
function sleep() {
  session++;
  close();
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
  if (restarts++ < 2) { sleep(); wakeUp(); }
  else if (silent) { sleep(); show('stopped', 'Tap to start · Toca para empezar'); }
}, 1000);
addEventListener('pageshow', e => { if (e.persisted) { sleep(); wakeUp(); } });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) checkVoice();
  if (document.hidden) { sleep(); setMuted(false); } else wakeUp();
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
  loadVoice(crashes ? 1 : undefined); // crashed last time: try the gentler way
} else voice.state = 'failed';
