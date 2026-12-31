// Hands the page blocks of 1024 samples: what the microphone hears, and at that same
// moment what the app itself is playing.
registerProcessor('mic', class extends AudioWorkletProcessor {
  constructor() { super(); this.mic = new Float32Array(1024); this.own = new Float32Array(1024); this.n = 0; }
  process([mic, own]) {
    const a = mic[0], b = own[0];
    if (a) for (let i = 0; i < a.length; i++) {
      this.mic[this.n] = a[i]; this.own[this.n] = b ? b[i] : 0;
      if (++this.n === 1024) { this.port.postMessage({ mic: this.mic.slice(), own: this.own.slice() }); this.n = 0; }
    }
    return true;
  }
});
