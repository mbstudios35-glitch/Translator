// Hands microphone samples to the page in ~1024-sample blocks.
registerProcessor('mic', class extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(1024); this.n = 0; }
  process([input]) {
    const ch = input[0];
    if (ch) for (const s of ch) {
      this.buf[this.n++] = s;
      if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice()); this.n = 0; }
    }
    return true;
  }
});
