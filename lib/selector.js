// SPDX-License-Identifier: MIT
// room-relay mic selector.
//
// Pure JavaScript, no DOM and no Node APIs, so the same file runs in Node
// tests, on the browser main thread and inside an AudioWorklet.
//
// Three layers:
//   LevelTracker   - per-signal block energy, smoothing, adaptive noise floor
//                    and an energy VAD with hangover.
//   MicSelector    - block-level decision logic: picks ONE active mic with
//                    hysteresis (margin + sustain time) and a hold time.
//   SelectorEngine - sample-level wrapper: cuts input into 20 ms blocks, runs
//                    MicSelector, applies a short equal-power crossfade on a
//                    switch and the half-duplex gate. In steady state the
//                    output is exactly the active mic's samples; mics are
//                    never summed except during the crossfade itself.

export const DEFAULTS = Object.freeze({
  blockMs: 20, // analysis block length
  // 'snr': compare how far each mic's speech stands above its OWN noise floor,
  // so phones with different microphone gain compare fairly and a mic in a
  // chatty or noisy corner loses. 'level': compare plain loudness.
  rankBy: 'snr',
  rankFloorMinDb: -75, // floors below this count as this (all equally quiet)
  speechBand: true, // measure levels in the speech band (see SpeechBand)
  switchMarginDb: 4, // a candidate must be this much better (smoothed)...
  switchMs: 150, // ...for at least this long (8 consecutive 20 ms blocks)
  holdMs: 400, // no further switch for this long after a switch
  rampMs: 10, // equal-power crossfade length on a switch, and gate ramp
  smoothingMs: 60, // time constant of the level used for comparisons
  vadMarginDb: 9, // speech = smoothed level this far above the noise floor
  vadMinDb: -70, // ...and above this absolute level (dBFS)
  vadHangoverMs: 200, // speech flag stays on this long after the last hit
  fallbackRecentMs: 2000, // see MicSelector._fallback
  floorRiseDbPerSec: 3, // noise floor creeps up slowly (speech is not noise)
  floorFallMs: 80, // and follows quiet blocks down quickly (time constant)
  digitalSilenceDb: -100, // below this a block is "no signal" (not yet
  // flowing, muted track, dead mic): it never moves the noise floor
  warmupMs: 1000, // after a mic's signal starts: learn the floor fast, no speech yet
  // A sudden drop far below the noise floor is not acoustic (a room does not
  // get 12 dB quieter than its own noise in 20 ms): it is a stream hiccup
  // (packet-loss concealment fading out). For up to dropoutMaxMs such blocks
  // do not move the floor, and the mic re-warms for dropoutWarmupMs after.
  dropoutDb: 12,
  dropoutMaxMs: 1000,
  dropoutWarmupMs: 300,
  // far-end VAD used for half-duplex gating
  farEndMarginDb: 9,
  farEndMinDb: -60,
  farEndHangoverMs: 300, // keep the mics gated through the echo tail
});

export const SILENCE_DB = -120;

/** Energy of samples[start, end) in dBFS (full-scale sine = -3 dBFS). */
export function levelDb(samples, start = 0, end = samples.length) {
  let sum = 0;
  for (let i = start; i < end; i++) sum += samples[i] * samples[i];
  return powerToDb(sum / Math.max(1, end - start));
}

export function powerToDb(meanSquare) {
  if (!(meanSquare > 1e-12)) return SILENCE_DB;
  return Math.max(SILENCE_DB, 10 * Math.log10(meanSquare));
}

/**
 * Equal-power crossfade gains at progress p in [0, 1].
 * gIn^2 + gOut^2 === 1 throughout; p = 1 means fully switched.
 */
export function equalPowerGains(p) {
  const x = Math.min(1, Math.max(0, p));
  if (x === 1) return { gOut: 0, gIn: 1 };
  if (x === 0) return { gOut: 1, gIn: 0 };
  return { gOut: Math.cos((Math.PI / 2) * x), gIn: Math.sin((Math.PI / 2) * x) };
}

/**
 * Speech band filter (2nd-order high-pass 250 Hz + low-pass 4 kHz) used for
 * measuring only: rumble, table knocks and hiss do not count as "louder".
 * The audio that is sent on is never filtered.
 */
export class SpeechBand {
  constructor(sampleRate, lowHz = 250, highHz = 4000) {
    this.hp = biquad('hp', lowHz, sampleRate);
    this.lp = biquad('lp', Math.min(highHz, sampleRate * 0.45), sampleRate);
    this.z = new Float64Array(4);
  }

  /** Filter one sample. */
  next(x) {
    const { hp, lp, z } = this;
    const y = hp[0] * x + z[0];
    z[0] = hp[1] * x - hp[3] * y + z[1];
    z[1] = hp[2] * x - hp[4] * y;
    const w = lp[0] * y + z[2];
    z[2] = lp[1] * y - lp[3] * w + z[3];
    z[3] = lp[2] * y - lp[4] * w;
    // decaying to nothing in digital silence: denormal numbers are very slow
    if (w < 1e-15 && w > -1e-15 && y < 1e-15 && y > -1e-15) z.fill(0);
    return w;
  }
}

/** Butterworth biquad coefficients [b0, b1, b2, a1, a2] (RBJ cookbook). */
function biquad(kind, hz, sampleRate) {
  const w = (2 * Math.PI * hz) / sampleRate;
  const c = Math.cos(w);
  const alpha = Math.sin(w) / Math.SQRT2;
  const a0 = 1 + alpha;
  const k = kind === 'hp' ? (1 + c) / 2 : (1 - c) / 2;
  return [k / a0, ((kind === 'hp' ? -2 : 2) * k) / a0, k / a0, (-2 * c) / a0, (1 - alpha) / a0];
}

/** Block level tracker with adaptive noise floor and energy VAD. */
export class LevelTracker {
  constructor(opts = {}, kind = 'mic') {
    const o = { ...DEFAULTS, ...opts };
    this.blockMs = o.blockMs;
    this.marginDb = kind === 'farEnd' ? o.farEndMarginDb : o.vadMarginDb;
    this.minDb = kind === 'farEnd' ? o.farEndMinDb : o.vadMinDb;
    this.hangoverMs = kind === 'farEnd' ? o.farEndHangoverMs : o.vadHangoverMs;
    this.riseDbPerBlock = (o.floorRiseDbPerSec * o.blockMs) / 1000;
    this.fallAlpha = 1 - Math.exp(-o.blockMs / o.floorFallMs);
    // The far-end reference is a clean digital signal: exact zeros between
    // words are real silence there, so it learns its floor from them.
    this.digitalSilenceDb = kind === 'farEnd' ? -Infinity : o.digitalSilenceDb;
    this.warmupMs = kind === 'farEnd' ? 0 : o.warmupMs;
    this.dropoutDb = kind === 'farEnd' ? Infinity : o.dropoutDb;
    this.dropoutMaxMs = o.dropoutMaxMs;
    this.dropoutWarmupMs = o.dropoutWarmupMs;
    this.lowRunMs = 0;
    this.signalMs = 0;
    this.smoothAlpha = o.smoothingMs > 0 ? 1 - Math.exp(-o.blockMs / o.smoothingMs) : 1;
    this.levelDb = SILENCE_DB;
    this.smoothedDb = SILENCE_DB;
    this.floorDb = null; // initialised from the first block
    this.restFloorDb = null; // the floor as it was between speech (used for ranking)
    this.speech = false; // over threshold now or within the hangover
    this.over = false; // over threshold in this very block
    this.hangLeftMs = 0;
    this.sinceSpeechMs = Infinity;
  }

  update(levelDbValue) {
    const level = Number.isFinite(levelDbValue) ? Math.max(SILENCE_DB, levelDbValue) : SILENCE_DB;
    this.levelDb = level;
    if (level <= this.digitalSilenceDb) {
      // No signal at all. Do not learn a floor from it, or the first real
      // room noise after it would look like speech.
      this.smoothedDb += (level - this.smoothedDb) * this.smoothAlpha;
      this.hangLeftMs = 0;
      this.speech = false;
      this.over = false;
      this.sinceSpeechMs += this.blockMs;
      return this;
    }
    if (this.floorDb !== null && this.signalMs > this.warmupMs && level < this.floorDb - this.dropoutDb) {
      this.lowRunMs += this.blockMs;
      if (this.lowRunMs <= this.dropoutMaxMs) {
        // treat as a dropout: like digital silence, plus a short re-warm after
        this.smoothedDb += (level - this.smoothedDb) * this.smoothAlpha;
        this.hangLeftMs = 0;
        this.speech = false;
        this.over = false;
        this.sinceSpeechMs += this.blockMs;
        return this;
      }
      // still this quiet after dropoutMaxMs: the room really got quieter
    } else if (this.lowRunMs > 0) {
      if (this.lowRunMs <= this.dropoutMaxMs) this.signalMs = Math.min(this.signalMs, this.warmupMs - this.dropoutWarmupMs);
      this.lowRunMs = 0;
    }
    this.signalMs += this.blockMs;
    if (this.floorDb === null) {
      this.floorDb = level;
      this.smoothedDb = level;
    } else if (this.signalMs <= this.warmupMs) {
      // A stream that just started (codec and jitter buffer settling) is
      // not trusted yet: the floor follows the level both ways.
      this.smoothedDb += (level - this.smoothedDb) * this.smoothAlpha;
      this.floorDb += (level - this.floorDb) * this.fallAlpha;
    } else {
      this.smoothedDb += (level - this.smoothedDb) * this.smoothAlpha;
      if (level < this.floorDb) this.floorDb += (level - this.floorDb) * this.fallAlpha;
      else this.floorDb += Math.min(level - this.floorDb, this.riseDbPerBlock);
    }
    const over =
      this.signalMs > this.warmupMs && this.smoothedDb > this.floorDb + this.marginDb && this.smoothedDb > this.minDb;
    this.over = over;
    if (over) this.hangLeftMs = this.hangoverMs;
    else this.hangLeftMs = Math.max(0, this.hangLeftMs - this.blockMs);
    this.speech = over || this.hangLeftMs > 0;
    // The floor creeps up while somebody talks on; that must not count against
    // the mic they talk into, so ranking uses the floor from before the speech.
    if (!this.speech || this.restFloorDb === null || this.floorDb < this.restFloorDb) this.restFloorDb = this.floorDb;
    this.sinceSpeechMs = this.speech ? 0 : this.sinceSpeechMs + this.blockMs;
    return this;
  }
}

/** Block-level active-mic decision logic. */
export class MicSelector {
  constructor(opts = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this.mics = new Map(); // id -> { tracker, muted }
    this.active = null;
    this.pendingId = null; // mic with enough evidence, waiting for the hold
    this.sinceSwitchMs = Infinity;
    this.frozen = false;
    this.timeMs = 0;
    this.switchCount = 0;
  }

  addMic(id) {
    if (!this.mics.has(id)) this.mics.set(id, { tracker: new LevelTracker(this.opts), muted: false });
  }

  /** Remove a mic. If it was active, move on immediately (no hold). */
  removeMic(id) {
    if (!this.mics.delete(id)) return null;
    if (this.pendingId === id) this.pendingId = null;
    if (this.active === id) return this._switchTo(this._fallback(), 'removed', id);
    return null;
  }

  /** What mics are compared by, in dB: higher = better. */
  _score(tracker) {
    if (this.opts.rankBy === 'level') return tracker.smoothedDb;
    return tracker.smoothedDb - Math.max(tracker.restFloorDb ?? SILENCE_DB, this.opts.rankFloorMinDb);
  }

  setMuted(id, muted) {
    const m = this.mics.get(id);
    if (m) m.muted = !!muted;
  }

  /** While frozen (mics gated) levels are tracked but no switch happens. */
  setFrozen(frozen) {
    this.frozen = !!frozen;
    if (this.frozen) this._resetPending();
  }

  /**
   * Feed one block. `levels` maps mic id -> block level in dBFS (object or
   * Map). Mics missing from `levels` count as silent for this block.
   * Returns { active, switched, from, reason }.
   */
  update(levels) {
    const get = levels instanceof Map ? (id) => levels.get(id) : (id) => levels[id];
    const blockMs = this.opts.blockMs;
    for (const [id, m] of this.mics) {
      const v = get(id);
      m.tracker.update(v === undefined ? SILENCE_DB : v);
    }
    this.timeMs += blockMs;
    this.sinceSwitchMs += blockMs;
    const none = { active: this.active, switched: false, from: this.active, reason: null };

    if (this.active !== null && this.mics.get(this.active)?.muted) {
      return this._switchTo(this._fallback(), 'muted', this.active);
    }
    if (this.frozen) return none;

    // Candidates must be over their speech threshold in this block, not just
    // in hangover: in a pause every mic sinks to its own noise floor, and a
    // noisier mic would otherwise look "louder" than the talker's.
    let best = null;
    let bestDb = -Infinity;
    for (const [id, m] of this.mics) {
      if (id === this.active || m.muted || !m.tracker.over) continue;
      if (this._score(m.tracker) > bestDb) {
        best = id;
        bestDb = this._score(m.tracker);
      }
    }

    if (this.active === null) {
      if (best !== null) return this._switchTo(best, 'first-speech', null);
      return none;
    }

    // Evidence per mic: +20 ms for every block in which it is over its speech
    // threshold AND at least switchMarginDb louder than the active mic; -10 ms
    // (half rate) for a block in which it is not; cleared when it stops
    // speaking. A switch needs switchMs of evidence: a sustained advantage
    // switches after exactly 150 ms, a shorter burst never does, and phones
    // whose streams arrive ~100 ms apart (different jitter buffers) still
    // build evidence even though their syllables do not line up.
    const activeDb = this._score(this.mics.get(this.active).tracker);
    let pending = null;
    for (const [id, m] of this.mics) {
      if (id === this.active || m.muted || !m.tracker.speech) {
        m.evidenceMs = 0;
        continue;
      }
      // small epsilon so that an exact 4.0 dB advantage counts as 4 dB
      const ahead = m.tracker.over && this._score(m.tracker) >= activeDb + this.opts.switchMarginDb - 1e-9;
      m.evidenceMs = ahead ? (m.evidenceMs || 0) + blockMs : Math.max(0, (m.evidenceMs || 0) - blockMs / 2);
      if (m.evidenceMs >= this.opts.switchMs && (pending === null || m.evidenceMs > this.mics.get(pending).evidenceMs)) {
        pending = id;
      }
    }
    this.pendingId = pending;
    if (pending !== null && this.sinceSwitchMs >= this.opts.holdMs) {
      return this._switchTo(pending, 'louder', this.active);
    }
    return none;
  }

  snapshot() {
    const mics = [];
    for (const [id, m] of this.mics) {
      const t = m.tracker;
      mics.push({
        id,
        levelDb: round1(t.levelDb),
        smoothedDb: round1(t.smoothedDb),
        floorDb: round1(t.floorDb ?? SILENCE_DB),
        score: round1(this._score(t)),
        speech: t.speech,
        muted: m.muted,
      });
    }
    return { active: this.active, frozen: this.frozen, switches: this.switchCount, mics };
  }

  // Used when the active mic is removed or muted: the loudest mic that is
  // speaking now, else the loudest one that heard speech in the last
  // fallbackRecentMs, else the cleanest (lowest floor) mic that has signal.
  _fallback() {
    let best = null;
    for (const recent of [0, this.opts.fallbackRecentMs]) {
      let bestDb = -Infinity;
      for (const [id, m] of this.mics) {
        if (m.muted || m.tracker.sinceSpeechMs > recent) continue;
        if (this._score(m.tracker) > bestDb) {
          best = id;
          bestDb = this._score(m.tracker);
        }
      }
      if (best !== null) return best;
    }
    let floor = Infinity;
    for (const [id, m] of this.mics) {
      if (m.muted || m.tracker.floorDb === null) continue; // never had a signal
      const f = m.tracker.floorDb;
      if (f < floor) {
        best = id;
        floor = f;
      }
    }
    return best;
  }

  _resetPending() {
    this.pendingId = null;
    for (const m of this.mics.values()) m.evidenceMs = 0;
  }

  _switchTo(id, reason, from) {
    this._resetPending();
    const switched = id !== this.active;
    this.active = id;
    if (switched) {
      this.sinceSwitchMs = 0;
      this.switchCount++;
    }
    return { active: id, switched, from, reason };
  }
}

/**
 * Sample-level engine: block analysis + selection + crossfade + gate.
 * Gate modes: 'auto' (gate while far-end speech), 'open', 'gated'.
 * Duplex: 'half' (gating applies) or 'headphones' (never gate).
 */
export class SelectorEngine {
  constructor(opts = {}) {
    if (!(opts.sampleRate > 0)) throw new Error('SelectorEngine needs a sampleRate');
    this.opts = { ...DEFAULTS, ...opts };
    this.sampleRate = opts.sampleRate;
    this.blockSize = Math.max(1, Math.round((this.sampleRate * this.opts.blockMs) / 1000));
    this.rampSamples = Math.max(1, Math.round((this.sampleRate * this.opts.rampMs) / 1000));
    this.selector = new MicSelector(this.opts);
    this.farEnd = new LevelTracker(this.opts, 'farEnd');
    this.acc = new Map(); // id -> sum of squares in current block
    this.bands = new Map(); // id -> SpeechBand (measuring only)
    this.farAcc = 0;
    this.blockPos = 0;
    this.fade = null; // { from, to, pos }
    this.gateMode = 'auto';
    this.duplex = 'half';
    this.gated = false;
    this.gateGain = 1;
    this.frames = 0;
    this.overlapSamples = 0; // samples where two mics contributed (crossfades only)
    this.lastDecision = null;
  }

  addMic(id) {
    this.selector.addMic(id);
    if (!this.acc.has(id)) this.acc.set(id, 0);
    if (this.opts.speechBand && !this.bands.has(id)) this.bands.set(id, new SpeechBand(this.sampleRate));
  }

  removeMic(id) {
    this.acc.delete(id);
    this.bands.delete(id);
    const d = this.selector.removeMic(id);
    if (this.fade && (this.fade.from === id || this.fade.to === id)) {
      // the departing mic contributes nothing any more
      if (this.fade.to === id) this.fade = null;
      else this.fade.from = null;
    }
    if (d && d.switched) this._startFade(null, d.active);
    return d;
  }

  setMuted(id, muted) {
    this.selector.setMuted(id, muted);
  }

  setGateMode(mode) {
    if (!['auto', 'open', 'gated'].includes(mode)) throw new Error(`bad gate mode ${mode}`);
    this.gateMode = mode;
  }

  setDuplex(duplex) {
    if (!['half', 'headphones'].includes(duplex)) throw new Error(`bad duplex ${duplex}`);
    this.duplex = duplex;
  }

  get active() {
    return this.selector.active;
  }

  _wantGated() {
    if (this.duplex === 'headphones') return false;
    if (this.gateMode === 'open') return false;
    if (this.gateMode === 'gated') return true;
    return this.farEnd.speech;
  }

  _startFade(from, to) {
    if (from === to) return;
    this.fade = { from, to, pos: 0 };
  }

  /**
   * inputs: Map id -> Float32Array (frames long); missing = silent.
   * farEnd: Float32Array or null. out: Float32Array written in place.
   */
  process(inputs, farEnd, out, frames = out.length) {
    const sel = this.selector;
    const R = this.rampSamples;
    const gateStep = 1 / R;
    for (let i = 0; i < frames; i++) {
      // analysis
      for (const [id, x] of inputs) {
        const prev = this.acc.get(id);
        if (prev !== undefined) {
          const band = this.bands.get(id);
          const s = band ? band.next(x[i]) : x[i];
          this.acc.set(id, prev + s * s);
        }
      }
      if (farEnd) this.farAcc += farEnd[i] * farEnd[i];
      if (++this.blockPos >= this.blockSize) this._endBlock();

      // output
      let y = 0;
      const f = this.fade;
      if (f) {
        f.pos++;
        const { gOut, gIn } = equalPowerGains(f.pos / R);
        const xf = f.from !== null ? inputs.get(f.from) : null;
        const xt = f.to !== null ? inputs.get(f.to) : null;
        if (xf && gOut > 0) y += gOut * xf[i];
        if (xt && gIn > 0) y += gIn * xt[i];
        if (xf && xt && gOut > 0 && gIn > 0) this.overlapSamples++;
        if (f.pos >= R) this.fade = null;
      } else if (sel.active !== null) {
        const xa = inputs.get(sel.active);
        y = xa ? xa[i] : 0; // exactly one mic, unscaled
      }

      // half-duplex gate (linear ramp of rampMs)
      if (this.gated && this.gateGain > 0) this.gateGain = Math.max(0, this.gateGain - gateStep);
      else if (!this.gated && this.gateGain < 1) this.gateGain = Math.min(1, this.gateGain + gateStep);
      out[i] = this.gateGain === 1 ? y : y * this.gateGain;
    }
    this.frames += frames;
    return out;
  }

  _endBlock() {
    const n = this.blockPos;
    this.blockPos = 0;
    const levels = new Map();
    for (const [id, sum] of this.acc) {
      levels.set(id, powerToDb(sum / n));
      this.acc.set(id, 0);
    }
    this.farEnd.update(powerToDb(this.farAcc / n));
    this.farAcc = 0;
    this.gated = this._wantGated();
    // freeze switching while gated or while the gate is still ramping
    this.selector.setFrozen(this.gated || this.gateGain < 1);
    const prev = this.selector.active;
    const d = this.selector.update(levels);
    if (d.switched) this._startFade(prev, d.active);
    this.lastDecision = d;
  }

  snapshot() {
    const s = this.selector.snapshot();
    return {
      ...s,
      gated: this.gated,
      gateMode: this.gateMode,
      duplex: this.duplex,
      gateGain: round1(this.gateGain * 10) / 10,
      farEnd: {
        levelDb: round1(this.farEnd.levelDb),
        floorDb: round1(this.farEnd.floorDb ?? SILENCE_DB),
        speech: this.farEnd.speech,
      },
      frames: this.frames,
      overlapSamples: this.overlapSamples,
      fading: !!this.fade,
    };
  }
}

function round1(v) {
  return Math.round(v * 10) / 10;
}
