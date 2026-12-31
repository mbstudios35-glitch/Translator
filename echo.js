// Tells a person talking apart from the app's own voice coming back through the
// phone's speaker. It knows exactly what is being played, learns how that sounds
// in the microphone (how late, and how loud at each pitch), and reports whatever
// that can't explain. Volume alone can't do this: the speaker is often louder.
const HOP = 1024, N = 2048, BANDS = 80, LAGS = 30, HISTORY = LAGS + 4;
const MARGIN = 10; // dB above what the app's own voice explains
const SHARE = 0.1; // of the bands, for it to count as a person
const COS = Float32Array.from({ length: N / 2 }, (_, i) => Math.cos(2 * Math.PI * i / N));
const SIN = Float32Array.from({ length: N / 2 }, (_, i) => Math.sin(2 * Math.PI * i / N));
const HANN = Float32Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
const re = new Float32Array(N), im = new Float32Array(N);

// Loudness in dB in each of 80 narrow bands from 150 to 5000 Hz.
function bands(x, edges) {
  for (let i = 0, j = 0; i < N; i++) {
    re[j] = x[i] * HANN[i]; im[j] = 0;
    let m = N >> 1;
    while (m >= 1 && j & m) { j ^= m; m >>= 1; }
    j |= m;
  }
  for (let size = 2; size <= N; size *= 2) {
    const half = size / 2, step = N / size;
    for (let i = 0; i < N; i += size) for (let k = 0; k < half; k++) {
      const c = COS[k * step], s = SIN[k * step], a = i + k, b = a + half;
      const x = re[b] * c + im[b] * s, y = im[b] * c - re[b] * s;
      re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
    }
  }
  const out = new Float32Array(BANDS);
  for (let b = 0; b < BANDS; b++) {
    let sum = 1e-7;
    for (let k = edges[b]; k < edges[b + 1]; k++) sum += re[k] * re[k] + im[k] * im[k];
    out[b] = 10 * Math.log10(sum / (edges[b + 1] - edges[b]));
  }
  return out;
}

// Each block is looked at together with the one before, to tell pitches apart better.
const SILENT = new Float32Array(HOP);
function slide(past, block) { past.copyWithin(0, HOP); past.set(block, N - HOP); return past; }

export class Echo {
  // saved: what save() gave last time on this phone
  constructor(rate, saved) {
    this.edges = [];
    for (let b = 0; b <= BANDS; b++) {
      const k = Math.round(150 * (5000 / 150) ** (b / BANDS) * N / rate);
      this.edges.push(b ? Math.max(k, this.edges[b - 1] + 1) : Math.max(1, k));
    }
    this.micPast = new Float32Array(N); this.refPast = new Float32Array(N);
    this.refs = []; this.match = new Float32Array(LAGS); this.frames = 0;
    this.noise = new Float32Array(BANDS).fill(-20);
    this.tail = new Float32Array(BANDS).fill(-70);
    this.micMean = new Float32Array(BANDS).fill(-30); this.refMean = new Float32Array(BANDS).fill(-30);
    const ok = saved?.gain?.length === BANDS && saved.gain.every(Number.isFinite);
    this.gain = Float32Array.from(ok ? saved.gain : Array(BANDS).fill(0));
    this.lag = ok ? saved.lag : -1;
    this.known = ok ? 1000 : 0; // how many frames the gains are based on
    this.first = [];
    this.active = 0; this.part = 0;
    this.heard = 0; // blocks of playback heard since the app was opened
    this.extra = 0; // dB of added caution after a false alarm
  }
  save() { return this.known > 60 ? { lag: this.lag, gain: [...this.gain].map(g => +g.toFixed(1)) } : null; }

  // Quiet moments without playback: the room's own noise.
  idle(mic) {
    const m = bands(slide(this.micPast, mic), this.edges);
    slide(this.refPast, SILENT);
    for (let b = 0; b < BANDS; b++) this.noise[b] += (m[b] - this.noise[b]) * (m[b] < this.noise[b] ? 0.2 : 0.01);
  }

  // One block of microphone and of playback sound. Returns undefined when the app has
  // not been making any sound, else how loud a person is in it (0 = nobody).
  push(mic, ref, rms, quiet) {
    if (ref.some(v => Math.abs(v) > 1e-4)) this.active = LAGS + 6;
    if (!(this.active > 0)) { if (quiet) this.idle(mic); return undefined; }
    this.active--;
    const share = this.hear(mic, ref);
    return share >= SHARE ? rms * this.part : 0;
  }

  // One block of microphone and of playback sound. Returns the share of bands (0-1)
  // holding sound that isn't the app's own, or 0 while it can't tell yet.
  hear(mic, ref) {
    const m = bands(slide(this.micPast, mic), this.edges), r = bands(slide(this.refPast, ref), this.edges);
    this.refs.unshift(r); if (this.refs.length > HISTORY) this.refs.pop();
    this.align(m, r);
    if (this.lag < 0) return 0;
    // The delay differs from one opening of the app to the next: be careful until
    // it has been measured again.
    const margin = MARGIN + this.extra + 8 * Math.max(0, 1 - this.heard / 70);
    let over = 0, usable = 0, extra = 0, all = 0;
    const near = [this.lag - 1, this.lag, this.lag + 1, this.lag + 2].map(l => this.refs[l]).filter(Boolean);
    if (!near.length) return 0;
    const ratios = [];
    for (let b = 0; b < BANDS; b++) {
      const loudest = Math.max(...near.map(x => x[b]));
      this.tail[b] = Math.max(loudest, this.tail[b] - 3); // the room rings on a little
      const expected = this.tail[b] + this.gain[b];
      if (loudest > -12 && loudest >= this.tail[b] - 1) ratios.push([b, m[b] - loudest]);
      if (this.known >= 25) {
        usable++;
        const power = 10 ** (m[b] / 10) * (this.edges[b + 1] - this.edges[b]);
        all += power;
        if (m[b] > Math.max(expected + margin, this.noise[b] + 9)) { over++; extra += power; }
      }
    }
    // Learn from the typical, not the loudest: someone talking over the voice for a
    // while must not be taken for the voice itself.
    if (ratios.length > BANDS / 4) {
      this.heard++;
      const step = this.known < 25 ? 0 : this.known < 150 ? 0.7 : 0.25;
      if (this.known < 25) this.first.push(ratios);
      for (const [b, x] of ratios) this.gain[b] += Math.sign(x - this.gain[b]) * step;
      if (++this.known === 25) {
        for (let b = 0; b < BANDS; b++) {
          const all = this.first.flat().filter(p => p[0] === b).map(p => p[1]).sort((x, y) => x - y);
          this.gain[b] = all.length ? all[all.length >> 1] : NaN;
        }
        const have = [...this.gain].filter(Number.isFinite).sort((x, y) => x - y);
        this.gain = this.gain.map(g => Number.isFinite(g) ? g : have[have.length >> 1]);
        this.first = [];
      }
    }
    this.part = all ? Math.sqrt(extra / all) : 0;
    return usable ? over / usable : 0;
  }

  // How late the played sound arrives in the microphone, in blocks: where the ups
  // and downs of the two match best.
  align(m, r) {
    if (!this.refs.some(x => x.some(v => v > -5))) return;
    const a = new Float32Array(BANDS);
    for (let b = 0; b < BANDS; b++) {
      this.micMean[b] += (m[b] - this.micMean[b]) * 0.05; this.refMean[b] += (r[b] - this.refMean[b]) * 0.05;
      a[b] = m[b] - this.micMean[b];
    }
    for (let l = 0; l < LAGS; l++) {
      const x = this.refs[l];
      let dot = 0, p = 1, q = 1;
      if (x) for (let b = 0; b < BANDS; b++) { const c = Math.max(x[b], -30) - Math.max(this.refMean[b], -30); dot += a[b] * c; p += a[b] * a[b]; q += c * c; }
      this.match[l] = this.match[l] * 0.996 + dot / Math.sqrt(p * q);
    }
    if (++this.frames < 20) return;
    let best = 0;
    for (let l = 1; l < LAGS; l++) if (this.match[l] > this.match[best]) best = l;
    if (this.lag < 0) { if (this.match[best] > 3) this.lag = best; } else if (this.match[best] > 3) this.lag = best;
  }
}
