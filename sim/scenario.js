// SPDX-License-Identifier: MIT
// The simulated meeting room shared by the audio generator and the runner.
// Times are seconds into each phone's (looping, 40 s) fake microphone file.

export const SAMPLE_RATE = 48000;
export const DURATION_S = 40;

/** Phones along the table. `pos` is in "seats"; each seat is ~1 m. */
export const PHONES = [
  { key: 'a', name: 'Desk A', pos: 0, marker: 3300, kind: 'voice' },
  { key: 'b', name: 'Desk B', pos: 1, marker: 3700, kind: 'voice' },
  { key: 'c', name: 'Desk C', pos: 2, marker: 4100, kind: 'voice' },
  { key: 'd', name: 'Fan corner', pos: 4, marker: 4500, kind: 'noise' },
  { key: 'e', name: 'Spare (silent)', pos: 3, marker: null, kind: 'silence' },
];

/** People talking, each sitting at a phone position, with turns. */
export const TALKERS = [
  { key: 'A', pos: 0, f0: 115, seed: 1, turns: [[3, 9.5], [23, 38]] },
  { key: 'B', pos: 1, f0: 175, seed: 2, turns: [[9.5, 16]] },
  { key: 'C', pos: 2, f0: 225, seed: 3, turns: [[16, 23]] },
];

/** A steady noise source (projector / fan) next to phone D. */
export const NOISE = { pos: 4, levelDbfs: -32 };

export const VOICE_DBFS = -18; // RMS of a talker at their own phone
export const SEAT_LOSS_DB = 6; // level drop per seat of distance
export const SEAT_DELAY_S = 0.003; // ~1 m of air per seat
export const MIC_SELF_NOISE_DBFS = -66;
export const MARKER_DBFS = -35; // RMS of each phone's identification tone

/** What the runner does, and what it expects, in phone-file time. */
export const TIMELINE = {
  killPhone: 'c',
  killAt: 20,
  toneOn: 29.5,
  toneOff: 32.5,
  forceOpenAt: 35.5,
  end: 38,
};

/**
 * Windows (file time) in which the selected phone must be `expect`. The
 * runner shrinks each window by the measured start skew between phones.
 */
export const EXPECT = [
  { from: 4.2, to: 9.4, expect: 'a', what: 'A talks' },
  { from: 10.7, to: 15.9, expect: 'b', what: 'speech moves to B' },
  { from: 17.2, to: 19.9, expect: 'c', what: 'speech moves to C' },
  { from: 21.0, to: 22.9, expect: 'b', what: 'C dropped mid-sentence: nearest phone B takes over' },
  { from: 24.2, to: 29.3, expect: 'a', what: 'speech moves back to A' },
];

/** Gate windows (file time). */
export const GATE_EXPECT = [
  { from: 30.1, to: 32.3, gated: true, what: 'far end talks: mics gated' },
  { from: 33.5, to: 35.3, gated: false, what: 'far end silent again: mics reopen' },
  { from: 36.1, to: 37.8, gated: false, what: 'far end talks, gate forced open: mics stay open' },
];
