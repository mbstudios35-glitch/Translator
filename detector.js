// Decides when someone is talking and when they have finished.
export const SILENCE_MS = 800;    // quiet needed before the translation is spoken
export const HEADSTART_MS = 350;  // quiet after which translation starts in the background
export const LONG_SILENCE_MS = 1100; // the same, once someone has talked for a while: they pause longer
const LONG_TURN_MS = 8000;
const START_MS = 60, BUTT_IN_MS = 160, MIN_VOICED_MS = 250, PREROLL_MS = 400, MAX_MS = 120000, FLOOR_MS = 4000;

export class Detector {
  // Long speech is handled in stretches: on.keep(quietMs) is asked, whenever talking picks
  // up again after a pause, whether what came before is done with. If so, the next
  // audio starts after it; if not, it starts from the beginning of that stretch.
  // After end(), the last stretch is held until release(), in case the person
  // wasn't finished after all: then start(true).
  // on: { start(continued), pause(samples), keep(), end(samples), cancel() }
  constructor(rate, on) { this.rate = rate; this.on = on; this.levels = []; this.reset(); }

  reset() {
    this.frames = []; this.talking = false; this.paused = false;
    this.loudMs = 0; this.voicedMs = 0; this.quietMs = 0; this.lastLoud = 0;
    this.held = null; this.voice = 0; this.long = false;
  }

  release() { this.held = null; }

  // Background noise = quietest moment of the last few seconds, so it keeps
  // adapting even mid-speech (there are always gaps between words).
  floor(rms, ms) {
    this.smooth = this.smooth === undefined ? rms : this.smooth * 0.7 + rms * 0.3;
    this.levels.push(this.smooth);
    const max = Math.round(FLOOR_MS / ms);
    if (this.levels.length > max) this.levels.shift();
    return this.levels.length < max ? 0.002 : Math.min(...this.levels);
  }

  // guard: level that counts as talking while the app itself is making sound
  push(frame, guard = 0) {
    const ms = frame.length / this.rate * 1000;
    let sum = 0;
    for (const s of frame) sum += s * s;
    const rms = Math.sqrt(sum / frame.length);
    const floor = this.floor(rms, ms);
    // Follow the main speaker: once their level is known, people talking further
    // away don't count as them carrying on.
    const loud = rms > (this.talking ? Math.max(0.003, floor * 2, this.voice * 0.14)
      : Math.max(0.005, floor * 3, guard, this.held ? this.voice * 0.3 : 0));
    if (this.talking && loud) this.voice += (rms - this.voice) * (rms > this.voice ? 0.2 : 0.01);

    this.frames.push(frame);
    this.loudMs = loud ? this.loudMs + ms : 0;

    if (!this.talking) {
      if (this.frames.length * ms > PREROLL_MS) this.frames.shift();
      if (this.loudMs >= (this.held ? BUTT_IN_MS : START_MS)) {
        const continued = !!this.held;
        this.talking = true; this.quietMs = 0;
        if (!continued) this.voice = rms;
        this.voicedMs = continued ? MIN_VOICED_MS : this.loudMs;
        this.on.start(continued);
        if (continued && !this.on.keep(SILENCE_MS)) this.frames = [...this.held, ...this.frames];
        this.held = null;
        this.lastLoud = this.frames.length;
      }
      return rms;
    }

    // A single click or bump must not count as someone resuming.
    if (loud) this.voicedMs += ms;
    if (this.loudMs >= START_MS) {
      if (this.paused) {
        this.paused = false;
        if (this.on.keep(this.quietMs)) { // begin a new stretch, a moment before this word
          this.frames = this.frames.slice(-Math.ceil((this.loudMs + 150) / ms));
          this.voicedMs = MIN_VOICED_MS;
        }
      }
      this.quietMs = 0; this.lastLoud = this.frames.length;
    } else this.quietMs += ms;

    if (this.quietMs >= HEADSTART_MS && !this.paused && this.voicedMs >= MIN_VOICED_MS) {
      this.paused = true; this.on.pause(this.audio(ms));
    }
    if (this.frames.length * ms > LONG_TURN_MS) this.long = true;
    this.wait = this.long ? LONG_SILENCE_MS : SILENCE_MS;
    if (this.quietMs >= this.wait || this.frames.length * ms >= MAX_MS) this.finish(ms);
    return rms;
  }

  finish(ms = 1024 / this.rate * 1000) {
    if (!this.talking) return;
    const ok = this.voicedMs >= MIN_VOICED_MS, audio = ok && this.audio(ms);
    const held = ok && this.spoken(ms), level = this.voice;
    this.reset();
    this.voice = level;
    if (ok) { this.held = held; this.on.end(audio); } else if (this.on.cancel()) this.held = [];
  }

  // Everything said so far, trimmed to 300 ms after the last word.
  spoken(ms) { return this.frames.slice(0, this.lastLoud + Math.ceil(300 / ms)); }

  audio(ms) {
    const keep = this.spoken(ms);
    const out = new Float32Array(keep.reduce((n, f) => n + f.length, 0));
    let at = 0;
    for (const f of keep) { out.set(f, at); at += f.length; }
    return out;
  }
}
