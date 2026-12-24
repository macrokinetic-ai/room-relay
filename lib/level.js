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
  clearDb: 15, // only sound this far above the room noise counts: word endings and breaths would drag the estimate down
  upAlpha: 0.2, // louder speech is believed within a third of a second (protects against blasting)
  downAlpha: 0.006, // quieter speech over about ten seconds, so the volume does not pump between words
};

export class AutoLevel {
  constructor(opts = {}) {
    this.opts = { ...LEVEL_DEFAULTS, ...opts };
    this.speechDb = null; // how loud this phone's speech usually is
  }

  /** Call about 16 times a second with the phone's smoothed level and noise floor while it has speech. */
  hear(levelDb, floorDb = -Infinity) {
    if (!Number.isFinite(levelDb) || levelDb < floorDb + this.opts.clearDb) return;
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
