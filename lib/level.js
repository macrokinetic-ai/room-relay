// SPDX-License-Identifier: MIT
// Automatic volume. Phones differ a lot in how loud their sound arrives (an
// iPhone with its voice processing off is some 25 dB quieter than a laptop
// microphone), so the hub learns how loud speech is on each phone and turns it
// up to one common level. Only speech moves the estimate, so pauses do not
// pump the room noise up.

export const LEVEL_DEFAULTS = {
  targetDb: -24, // speech level to aim for (smoothed level, dBFS)
  maxGainDb: 36,
  minGainDb: 0, // never turn a phone down: the limiter looks after loud ones
  upAlpha: 0.25, // louder speech is believed quickly (protects against blasting)
  downAlpha: 0.02, // quieter speech slowly (someone leaning back, a soft word)
};

export class AutoLevel {
  constructor(opts = {}) {
    this.opts = { ...LEVEL_DEFAULTS, ...opts };
    this.speechDb = null; // how loud this phone's speech usually is
  }

  /** Call with the phone's smoothed level for every block in which it has speech. */
  hear(levelDb) {
    if (!Number.isFinite(levelDb)) return;
    if (this.speechDb === null) this.speechDb = levelDb;
    else this.speechDb += (levelDb - this.speechDb) * (levelDb > this.speechDb ? this.opts.upAlpha : this.opts.downAlpha);
  }

  /** Gain to apply, in dB. null until speech has been heard. */
  get gainDb() {
    if (this.speechDb === null) return null;
    const { targetDb, minGainDb, maxGainDb } = this.opts;
    return Math.max(minGainDb, Math.min(maxGainDb, targetDb - this.speechDb));
  }
}

/** Curve for a WaveShaper: straight up to half scale, then bends so it never reaches full scale. */
export function softLimitCurve(n = 2049) {
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    const a = Math.abs(x);
    curve[i] = Math.sign(x) * (a <= 0.5 ? a : 0.5 + 0.45 * Math.tanh((a - 0.5) / 0.45));
  }
  return curve;
}
