// Decides when someone is talking and when they have finished.
export const SILENCE_MS = 2200;   // quiet needed before the translation is spoken
export const HEADSTART_MS = 1100; // quiet after which translation starts in the background
const START_MS = 60, MIN_VOICED_MS = 250, PREROLL_MS = 400, MAX_MS = 120000, FLOOR_MS = 4000;

export class Detector {
  // on: { start(), pause(samples), resume(), end(samples), cancel() }
  constructor(rate, on) { this.rate = rate; this.on = on; this.levels = []; this.reset(); }

  reset() {
    this.frames = []; this.talking = false; this.paused = false;
    this.loudMs = 0; this.voicedMs = 0; this.quietMs = 0; this.lastLoud = 0;
  }

  // Background noise = quietest moment of the last few seconds, so it keeps
  // adapting even mid-speech (there are always gaps between words).
  floor(rms, ms) {
    this.smooth = this.smooth === undefined ? rms : this.smooth * 0.7 + rms * 0.3;
    this.levels.push(this.smooth);
    const max = Math.round(FLOOR_MS / ms);
    if (this.levels.length > max) this.levels.shift();
    return this.levels.length < max ? 0.003 : Math.min(...this.levels);
  }

  push(frame) {
    const ms = frame.length / this.rate * 1000;
    let sum = 0;
    for (const s of frame) sum += s * s;
    const rms = Math.sqrt(sum / frame.length);
    const floor = this.floor(rms, ms);
    const loud = rms > (this.talking ? Math.max(0.005, floor * 2) : Math.max(0.008, floor * 3));

    this.frames.push(frame);
    this.loudMs = loud ? this.loudMs + ms : 0;

    if (!this.talking) {
      if (this.frames.length * ms > PREROLL_MS) this.frames.shift();
      if (this.loudMs >= START_MS) {
        this.talking = true; this.voicedMs = this.loudMs; this.quietMs = 0;
        this.lastLoud = this.frames.length;
        this.on.start();
      }
      return rms;
    }

    // A single click or bump must not count as someone resuming.
    if (loud) this.voicedMs += ms;
    if (this.loudMs >= START_MS) {
      this.quietMs = 0; this.lastLoud = this.frames.length;
      if (this.paused) { this.paused = false; this.on.resume(); }
    } else this.quietMs += ms;

    if (this.quietMs >= HEADSTART_MS && !this.paused && this.voicedMs >= MIN_VOICED_MS) {
      this.paused = true; this.on.pause(this.audio(ms));
    }
    if (this.quietMs >= SILENCE_MS || this.frames.length * ms >= MAX_MS) this.finish(ms);
    return rms;
  }

  finish(ms = 1024 / this.rate * 1000) {
    if (!this.talking) return;
    const ok = this.voicedMs >= MIN_VOICED_MS, audio = ok && this.audio(ms);
    this.reset();
    ok ? this.on.end(audio) : this.on.cancel();
  }

  // Everything said so far, trimmed to 300 ms after the last word.
  audio(ms) {
    const keep = this.frames.slice(0, this.lastLoud + Math.ceil(300 / ms));
    const out = new Float32Array(keep.reduce((n, f) => n + f.length, 0));
    let at = 0;
    for (const f of keep) { out.set(f, at); at += f.length; }
    return out;
  }
}
