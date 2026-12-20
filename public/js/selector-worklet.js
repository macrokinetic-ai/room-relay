// SPDX-License-Identifier: MIT
// AudioWorklet wrapper around lib/selector.js.
// Input 0 = far-end reference (for half-duplex gating), inputs 1..N = phone
// slots. One mono output: exactly one phone at a time (see SelectorEngine).
import { SelectorEngine } from '../lib/selector.js';

const STATE_EVERY_FRAMES = 2880; // post a snapshot about every 60 ms at 48 kHz
const TAP_CHUNK = 4800; // test-mode PCM tap chunk (100 ms at 48 kHz)

class RoomRelaySelector extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const po = options.processorOptions || {};
    this.slots = po.slots || 16;
    this.engine = new SelectorEngine({ sampleRate, ...(po.selector || {}) });
    this.slotIds = new Array(this.slots).fill(null);
    this.inputsMap = new Map();
    this.zero = new Float32Array(128);
    this.sinceState = 0;
    this.tap = null;
    this.tapPos = 0;
    this.port.onmessage = (ev) => this.onMessage(ev.data);
  }

  onMessage(m) {
    switch (m.type) {
      case 'add':
        if (m.slot >= 0 && m.slot < this.slots) {
          this.slotIds[m.slot] = m.id;
          this.engine.addMic(m.id);
        }
        break;
      case 'remove': {
        const slot = this.slotIds.indexOf(m.id);
        if (slot >= 0) this.slotIds[slot] = null;
        this.engine.removeMic(m.id);
        break;
      }
      case 'mute':
        this.engine.setMuted(m.id, m.muted);
        break;
      case 'gateMode':
        this.engine.setGateMode(m.mode);
        break;
      case 'duplex':
        this.engine.setDuplex(m.duplex);
        break;
      case 'tap':
        this.tap = m.on ? new Float32Array(TAP_CHUNK) : null;
        this.tapPos = 0;
        break;
      default:
        break;
    }
  }

  process(inputs, outputs) {
    const out = outputs[0][0];
    const frames = out.length;
    if (this.zero.length !== frames) this.zero = new Float32Array(frames);
    const map = this.inputsMap;
    map.clear();
    for (let s = 0; s < this.slots; s++) {
      const id = this.slotIds[s];
      if (id === null) continue;
      const ch = inputs[s + 1] && inputs[s + 1][0];
      map.set(id, ch && ch.length === frames ? ch : this.zero);
    }
    const far = inputs[0] && inputs[0][0] && inputs[0][0].length === frames ? inputs[0][0] : null;
    this.engine.process(map, far, out, frames);
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);

    if (this.tap) {
      for (let i = 0; i < frames; i++) {
        this.tap[this.tapPos++] = out[i];
        if (this.tapPos === TAP_CHUNK) {
          this.port.postMessage({ type: 'tap', pcm: this.tap }, [this.tap.buffer]);
          this.tap = new Float32Array(TAP_CHUNK);
          this.tapPos = 0;
        }
      }
    }

    this.sinceState += frames;
    if (this.sinceState >= STATE_EVERY_FRAMES) {
      this.sinceState = 0;
      this.port.postMessage({ type: 'state', state: this.engine.snapshot(), time: currentTime });
    }
    return true;
  }
}

registerProcessor('room-relay-selector', RoomRelaySelector);
