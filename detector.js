// Collects everything said until the Translate button is pressed. Nothing here
// decides that someone is finished; it only finds good places to divide long
// speech, so that each stretch can be translated while the talking goes on.
const HEADSTART_MS = 220;     // quiet after which a stretch is translated in the background
const SHORT_PAUSE_MS = 160, ANY_PAUSE_AFTER_MS = 15000; // a long stretch takes a shorter pause
const CUT_AFTER_MS = 20000;   // no pause at all: cut at the quietest moment
const START_MS = 60, MIN_VOICED_MS = 250, PREROLL_MS = 400, FLOOR_MS = 4000;
const LONG_QUIET_MS = 4000, KEEP_QUIET_MS = 2500; // long silences are not stored

export class Detector {
  // on.start(): talking begins. on.pause(samples): a pause; this is the stretch so far.
  // on.keep(quietMs): talking again; is that stretch done with? If so the next one
  // starts right after it, if not it goes on growing.
  constructor(rate, on) { this.rate = rate; this.on = on; this.levels = []; this.reset(); }

  reset() {
    this.frames = []; this.rmss = []; this.talking = false; this.paused = false;
    this.loudMs = 0; this.voicedMs = 0; this.quietMs = 0; this.lastLoud = 0; this.sent = 0;
    this.voice = 0; this.held = null;
  }

  // Background noise = quietest moment of the last few seconds, so it keeps
  // adapting even mid-speech (there are always gaps between words).
  floor(rms, ms) {
    this.smooth = this.smooth === undefined ? rms : this.smooth * 0.7 + rms * 0.3;
    this.levels.push(this.smooth);
    const max = Math.round(FLOOR_MS / ms);
    if (this.levels.length > max) this.levels.shift();
    return this.levels.length < max ? 0.002 : Math.min(...this.levels);
  }

  push(frame) {
    const ms = this.ms = frame.length / this.rate * 1000;
    let sum = 0;
    for (const s of frame) sum += s * s;
    const rms = Math.sqrt(sum / frame.length), floor = this.floor(rms, ms);
    // Follow the main speaker: people further away don't count as them going on.
    // Forget their level after a while, in case they go on more softly.
    const loud = rms > (this.talking ? Math.max(0.003, floor * 2, this.voice * 0.14) : Math.max(0.005, floor * 3));
    if (loud) this.voice += (rms - this.voice) * (rms > this.voice ? 0.2 : 0.01);
    else if (this.quietMs > 1000) this.voice *= 0.98;
    this.loudMs = loud ? this.loudMs + ms : 0;
    this.frames.push(frame); this.rmss.push(rms);

    if (!this.talking) {
      while (this.frames.length * ms > PREROLL_MS) this.drop(0);
      if (this.loudMs >= START_MS) {
        this.talking = true; this.quietMs = 0; this.voicedMs = this.loudMs; this.lastLoud = this.frames.length;
        this.on.start();
      }
      return rms;
    }

    if (loud) this.voicedMs += ms;
    if (this.loudMs >= START_MS) {
      if (this.paused) {
        this.paused = false;
        if (this.on.keep(this.quietMs)) this.next();
      }
      this.quietMs = 0; this.lastLoud = this.frames.length;
    } else this.quietMs += ms;

    const length = this.frames.length * ms, enough = this.voicedMs >= MIN_VOICED_MS;
    if (this.quietMs >= (length > ANY_PAUSE_AFTER_MS ? SHORT_PAUSE_MS : HEADSTART_MS) && !this.paused && enough) {
      this.paused = true; this.on.pause(this.audio());
    } else if (length > CUT_AFTER_MS && !this.paused) {
      const from = this.rmss.length - Math.round(5000 / ms), soft = i => this.rmss[i - 1] + this.rmss[i] + this.rmss[i + 1];
      let at = from;
      for (let i = from; i < this.rmss.length - 1; i++) if (soft(i) < soft(at)) at = i;
      this.on.pause(join(this.frames.slice(0, at)));
      this.sent = at;
      if (this.on.keep(Infinity)) this.next();
    }
    if (this.quietMs > LONG_QUIET_MS) {
      if (!enough) { this.talking = false; this.voicedMs = 0; } // it was only a click or a bump
      else if ((this.frames.length - this.spoken()) * ms > KEEP_QUIET_MS) this.drop(this.spoken());
    }
    return rms;
  }

  drop(i) { this.frames.splice(i, 1); this.rmss.splice(i, 1); }

  next() {
    this.frames = this.frames.slice(this.sent); this.rmss = this.rmss.slice(this.sent);
    this.lastLoud = this.frames.length; this.voicedMs = MIN_VOICED_MS;
  }

  // Translate was pressed: the last stretch, or null if there is nothing (new) in it.
  // It is held, in case the button was pressed too soon.
  take() {
    this.more = false;
    if (!this.talking || this.voicedMs < 100) { this.reset(); return null; }
    // Something said softly since the last pause, not loud enough to count as going
    // on, still belongs to the message.
    if (this.paused) {
      const faint = Math.max(0.0025, Math.min(...this.levels) * 2, this.voice * 0.06);
      const after = this.rmss.map((v, i) => i >= this.sent && v > faint ? i : -1).filter(i => i >= 0);
      if (after.length * this.ms >= 120) { this.more = true; this.lastLoud = after.at(-1) + 1; }
    }
    const samples = this.audio(), { voice } = this;
    const held = { frames: this.frames.slice(0, this.sent), rmss: this.rmss.slice(0, this.sent), lastLoud: this.lastLoud };
    this.reset();
    this.held = held; this.voice = voice;
    return samples;
  }

  // Go on with the stretch that was held, as after an ordinary pause.
  resume() {
    const { held, voice } = this;
    this.reset();
    if (!held) return;
    Object.assign(this, held, { voice, talking: true, paused: true, sent: held.frames.length, voicedMs: MIN_VOICED_MS });
  }

  // How many blocks there are up to 300 ms after the last word.
  spoken() { return Math.min(this.frames.length, this.lastLoud + Math.ceil(300 / this.ms)); }

  audio() { this.sent = this.spoken(); return join(this.frames.slice(0, this.sent)); }
}

function join(frames) {
  const out = new Float32Array(frames.reduce((n, f) => n + f.length, 0));
  let at = 0;
  for (const f of frames) { out.set(f, at); at += f.length; }
  return out;
}
