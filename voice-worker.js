// Speaks text with Supertonic, a neural voice that runs on the phone itself:
// no account, no usage limit, and it works offline once downloaded.
// Pipeline adapted from supertone-inc/supertonic (MIT, see voice/LICENSE).
import * as ort from './voice/ort.wasm.min.mjs';

// Extra threads need headers that sw.js adds (not on iPhone, where one fast core is safer).
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
ort.env.wasm.wasmPaths = new URL('voice/', import.meta.url).href;

const CACHE = 'habla-voice-2'; // change when the voice files change
const FILES = ['duration_predictor.int8.onnx', 'text_encoder.int8.onnx', 'vector_estimator.int8.onnx', 'vocoder-clean.onnx', 'voice.bin', 'unicode_indexer.bin'];
const TOTAL = 145219609; // bytes, for the progress figure
const RATE = 44100, CHUNK = 512 * 6, CHANNELS = 24 * 6;
let engine;

async function file(name, onBytes) {
  const url = new URL('voice/' + name, import.meta.url).href;
  const cache = await caches.open(CACHE).catch(() => null);
  const hit = await cache?.match(url);
  if (hit) { const b = new Uint8Array(await hit.arrayBuffer()); onBytes(b.length); return b; }
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${name}: ${res.status}`);
  const parts = [], reader = res.body.getReader();
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); size += value.length; onBytes(value.length);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  await cache?.put(url, new Response(all)).catch(() => {}); // storage full: just download again next time
  return all;
}

async function load() {
  // Download everything before building, so the two never compete for memory.
  let got = 0;
  for (const name of FILES) await file(name, n => { got += n; postMessage({ progress: Math.min(100, Math.floor(got / TOTAL * 100)) }); });
  postMessage({ building: true });
  // Clear out files that an earlier version stored.
  const cache = await caches.open(CACHE).catch(() => null);
  for (const r of await cache?.keys() || []) if (!FILES.some(f => r.url.endsWith('/' + f))) await cache.delete(r);
  const count = () => {};
  const sessions = [];
  for (const name of FILES.slice(0, 4)) { // one at a time keeps peak memory low
    const options = { executionProviders: ['wasm'] };
    // Unpack this one's weights once at start-up instead of on every phrase.
    if (name.startsWith('vocoder')) options.extra = { session: { disable_quant_qdq: '1' } };
    sessions.push(await ort.InferenceSession.create(await file(name, count), options));
  }
  // voice.bin: six int64 sizes, then every voice's text style, then every voice's timing style.
  const bin = (await file('voice.bin', count)).buffer;
  const [n, a, b, , c, d] = Array.from(new BigInt64Array(bin, 0, 6), Number);
  const styles = Array.from({ length: n }, (_, v) => ({
    style_ttl: new ort.Tensor('float32', new Float32Array(bin, 48 + v * a * b * 4, a * b), [1, a, b]),
    style_dp: new ort.Tensor('float32', new Float32Array(bin, 48 + (n * a * b + v * c * d) * 4, c * d), [1, c, d]),
  }));
  engine = {
    sessions, styles, ids: new Int32Array((await file('unicode_indexer.bin', count)).buffer),
  };
}

function clean(text, lang) {
  text = text.normalize('NFKD').replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[–‑—]/g, '-').replace(/[“”«»]/g, '"').replace(/[‘’´`]/g, "'").replace(/[_[\]|/#→←\\]/g, ' ')
    .replace(/ ([,.!?;:'])/g, '$1').replace(/\s+/g, ' ').trim();
  if (!/[.!?;:,'")]$/.test(text)) text += '.';
  return `<${lang}>${text}</${lang}>`;
}

async function synth(text, lang, voice, steps, id = Infinity) {
  const { sessions: [timing, encoder, estimator, vocoder], ids, styles } = engine;
  const { style_ttl, style_dp } = styles[voice];
  const chars = Array.from(clean(text, lang), ch => ids[ch.codePointAt(0)] ?? -1).filter(id => id >= 0);
  const text_ids = new ort.Tensor('int64', BigInt64Array.from(chars, BigInt), [1, chars.length]);
  const text_mask = new ort.Tensor('float32', new Float32Array(chars.length).fill(1), [1, 1, chars.length]);
  const seconds = (await timing.run({ text_ids, style_dp, text_mask })).duration.data[0];
  const { text_emb } = await encoder.run({ text_ids, style_ttl, text_mask });

  const len = Math.ceil(seconds * RATE / CHUNK);
  const latent_mask = new ort.Tensor('float32', new Float32Array(len).fill(1), [1, 1, len]);
  const noise = Float32Array.from({ length: CHANNELS * len }, () =>
    Math.sqrt(-2 * Math.log(Math.max(1e-4, Math.random()))) * Math.cos(2 * Math.PI * Math.random()));
  let latent = new ort.Tensor('float32', noise, [1, CHANNELS, len]);
  const total_step = new ort.Tensor('float32', [steps], [1]);
  for (let i = 0; i < steps; i++) {
    await new Promise(r => setTimeout(r)); // lets a "stop" message in
    if (id <= latest) return null;
    latent = (await estimator.run({
      noisy_latent: latent, text_emb, style_ttl, latent_mask, text_mask, total_step,
      current_step: new ort.Tensor('float32', [i], [1]),
    })).denoised_latent;
  }
  return trim((await vocoder.run({ latent })).wav_tts.data.subarray(0, Math.floor(seconds * RATE)));
}

// Drops the silence around a phrase, so the pauses between phrases stay natural.
function trim(wave) {
  const limit = wave.reduce((m, v) => Math.max(m, Math.abs(v)), 0) * 0.015, edge = Math.round(RATE * 0.04);
  let a = 0, b = wave.length;
  while (a < b && Math.abs(wave[a]) < limit) a++;
  while (b > a && Math.abs(wave[b - 1]) < limit) b--;
  return wave.slice(Math.max(0, a - edge), Math.min(wave.length, b + edge * 2));
}

// Whole sentences, so the voice keeps its natural flow. Only a very long one is
// cut, at a comma, because the model can't take more.
function pieces(text) {
  const out = [];
  for (const s of text.match(/[^.!?]+[.!?]*["')]*\s*|[.!?]+/g) || [text]) {
    if (out.length && (out.at(-1).length < (out.length === 1 ? 12 : 25) || s.trim().length < 12)) out[out.length - 1] += s; else out.push(s);
  }
  return out.flatMap(s => s.length < 220 ? [s] : s.match(/.{60,200}?[,;:](?=\s)|.+$/gs)).map(s => s.trim()).filter(Boolean);
}

let latest = 0, queue = Promise.resolve();
onmessage = ({ data: m }) => {
  if (m.stop) { latest = m.stop; return; }
  queue = queue.then(async () => {
    try {
      if (m.load) { 
        await load();
        await synth('Hola.', 'es', m.voice, 1); // the first run is always slow
        const t = performance.now();
        const test = await synth('Buenos días, ¿cómo está usted?', 'es', m.voice, 5);
        postMessage({ ready: true, cost: (performance.now() - t) / 1000 / (test.length / RATE) });
        return;
      }
      const list = pieces(m.text);
      for (const [i, piece] of list.entries()) {
        if (m.id <= latest) break;
        const t = performance.now(), samples = await synth(piece, m.lang, m.voice, m.steps, m.id);
        if (!samples) break;
        const cost = (performance.now() - t) / 1000 / (samples.length / RATE);
        postMessage({ id: m.id, samples, rate: RATE, cost, chars: piece.length, left: list.slice(i + 1).map(p => p.length) }, [samples.buffer]);
      }
      postMessage({ id: m.id, done: true });
    } catch (e) { postMessage({ id: m.id, error: String(e?.message || e) }); }
  });
};
