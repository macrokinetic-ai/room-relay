// SPDX-License-Identifier: MIT
// Test recording: posts every connected input as 16-bit PCM, 100 ms at a time.
const CHUNK = 4800;

class RoomRelayRecorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.port.onmessage = (ev) => {
      this.on = ev.data.on;
      this.start = 0;
      this.reset();
    };
    this.reset();
  }

  reset() {
    this.pos = 0;
    this.bufs = new Map();
  }

  process(inputs) {
    if (!this.on) return true;
    const frames = 128;
    for (let n = 0; n < inputs.length; n++) {
      const x = inputs[n][0];
      if (!x) continue;
      let b = this.bufs.get(n);
      if (!b) this.bufs.set(n, (b = new Int16Array(CHUNK)));
      for (let i = 0; i < x.length && this.pos + i < CHUNK; i++) b[this.pos + i] = Math.max(-1, Math.min(1, x[i])) * 32767;
    }
    this.pos += frames;
    if (this.pos + frames > CHUNK) {
      const n = this.pos;
      const out = [...this.bufs].map(([input, b]) => ({ input, pcm: b.slice(0, n) }));
      this.port.postMessage({ start: this.start, frames: n, inputs: out }, out.map((o) => o.pcm.buffer));
      this.start += n;
      this.reset();
    }
    return true;
  }
}

registerProcessor('room-relay-recorder', RoomRelayRecorder);
