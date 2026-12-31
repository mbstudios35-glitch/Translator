// Speaks text with Supertonic, a neural voice that runs on the phone itself:
// no account, no usage limit, and it works offline once downloaded.
// Pipeline adapted from supertone-inc/supertonic (MIT, see voice/LICENSE).
import * as ort from './voice/ort.wasm.min.mjs';

ort.env.wasm.initTimeout = 15000;
ort.env.wasm.wasmPaths = new URL('voice/', import.meta.url).href;

const CACHE = 'habla-voice-2'; // change when the voice files change
const FILES = ['duration_predictor.int8.onnx', 'text_encoder.int8.onnx', 'vector_estimator.int8.onnx', 'vocoder-clean.onnx', 'voice.bin', 'unicode_indexer.bin'];
const TOTAL = 145219609; // bytes, for the progress figure
const RATE = 44100, CHUNK = 512 * 6, CHANNELS = 24 * 6;
const FIRST_PART = 9, LOOK_BACK = 16; // in frames of 70 ms
const OVERLAP = 441; // 10 ms shared by both parts, for a seamless join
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
  // Tell a first download from simply opening what is already saved here.
  const saved = await Promise.all(FILES.map(async name => !!(await caches.match(new URL('voice/' + name, self.location)).catch(() => null))));
  if (saved.every(Boolean)) postMessage({ saved: true });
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

// Hands over the speech in up to two parts, so that the first can already play
// while the second is made. onPart gets { samples, last, total, rest }.
async function synth(text, lang, voice, steps, onPart, id = 0) {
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
    if (stopped.has(id)) return;
    latent = (await estimator.run({
      noisy_latent: latent, text_emb, style_ttl, latent_mask, text_mask, total_step,
      current_step: new ort.Tensor('float32', [i], [1]),
    })).denoised_latent;
  }
  const sound = async (from, to) => (await vocoder.run({
    latent: from || to < len ? cut(latent, from, to) : latent,
  })).wav_tts.data;
  const end = Math.floor(seconds * RATE);
  if (len < FIRST_PART + 6) return onPart({ samples: trim((await sound(0, len)).subarray(0, end), true, true), last: true, total: seconds, rest: 0 });

  // The vocoder only looks backwards, so the start can be made without the rest,
  // and the rest only needs a little of what came before.
  const t = performance.now();
  const head = await sound(0, FIRST_PART), join = FIRST_PART * CHUNK;
  const perFrame = (performance.now() - t) / 1000 / FIRST_PART, from = Math.max(0, FIRST_PART - LOOK_BACK);
  onPart({ samples: trim(head.subarray(0, join), true, false), last: false, total: seconds, rest: perFrame * (len - from) });
  await new Promise(r => setTimeout(r));
  if (stopped.has(id)) return;
  const tail = await sound(from, len), skip = from * CHUNK;
  onPart({ samples: trim(tail.subarray(join - OVERLAP - skip, end - skip), false, true), last: true, total: seconds, rest: 0 });
}

function cut(latent, from, to) {
  const len = latent.dims[2], n = to - from, out = new Float32Array(CHANNELS * n);
  for (let c = 0; c < CHANNELS; c++) out.set(latent.data.subarray(c * len + from, c * len + to), c * n);
  return new ort.Tensor('float32', out, [1, CHANNELS, n]);
}

// Drops the silence around a phrase, so the pauses between phrases stay natural.
function trim(wave, start, finish) {
  const limit = wave.reduce((m, v) => Math.max(m, Math.abs(v)), 0) * 0.015, edge = Math.round(RATE * 0.03);
  let a = 0, b = wave.length;
  while (start && a < b && Math.abs(wave[a]) < limit) a++;
  while (finish && b > a && Math.abs(wave[b - 1]) < limit) b--;
  return wave.slice(Math.max(0, a - edge), Math.min(wave.length, b + edge * 2));
}

const stopped = new Set();
let queue = Promise.resolve();
onmessage = ({ data: m }) => {
  if (m.ping) return postMessage({ id: 'ping' });
  if (m.stop) { stopped.add(m.stop); return; }
  queue = queue.then(async () => {
    try {
      if (m.load) {
        ort.env.wasm.numThreads = self.crossOriginIsolated ? m.threads : 1; // sw.js adds the headers this needs
        await load();
        const none = () => {};
        await synth('Hola, buenos días.', 'es', m.voice, 1, none); // the first run is always slow
        const t = performance.now();
        let total;
        await synth('Buenos días, ¿cómo está usted?', 'es', m.voice, 5, p => { total = p.total; });
        postMessage({ ready: true, cost: (performance.now() - t) / 1000 / total });
        return;
      }
      if (stopped.has(m.id)) return;
      const t = performance.now();
      await synth(m.text, m.lang, m.voice, m.steps, p => {
        const cost = (performance.now() - t) / 1000 / p.total;
        postMessage({ id: m.id, piece: m.piece, rate: RATE, cost, ...p }, [p.samples.buffer]);
      }, m.id);
    } catch (e) { postMessage({ id: m.id, error: String(e?.message || e) }); }
  });
};
