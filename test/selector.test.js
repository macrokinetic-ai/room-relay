// SPDX-License-Identifier: MIT
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  LevelTracker,
  MicSelector,
  SelectorEngine,
  equalPowerGains,
  levelDb,
} from '../lib/selector.js';

const SR = 48000;
const BLOCK = (SR * DEFAULTS.blockMs) / 1000; // 960 samples
const RAMP = (SR * DEFAULTS.rampMs) / 1000; // 480 samples

// Deterministic PRNG so tests never flake.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Run a MicSelector over `n` blocks with a level function; returns decisions. */
function run(sel, n, levelsAt) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(sel.update(levelsAt(i)));
  return out;
}

/** Selector (no smoothing, for exact timing) with a and b settled at -60 dBFS and `a` active. */
function settledPair(extra = {}) {
  const sel = new MicSelector({ smoothingMs: 0, ...extra });
  sel.addMic('a');
  sel.addMic('b');
  run(sel, 50, () => ({ a: -60, b: -60 }));
  assert.equal(sel.active, null, 'nobody selected while silent');
  const d = sel.update({ a: -20, b: -60 });
  assert.equal(d.switched, true);
  assert.equal(sel.active, 'a');
  run(sel, 30, () => ({ a: -20, b: -60 })); // past the 400 ms hold
  return sel;
}

describe('hysteresis', () => {
  test('a 3 dB advantage never switches', () => {
    const sel = settledPair();
    const ds = run(sel, 100, () => ({ a: -20, b: -17 })); // 2 s
    assert.ok(ds.every((d) => !d.switched));
    assert.equal(sel.active, 'a');
  });

  test('a 4 dB advantage sustained for 150 ms switches (8th 20 ms block)', () => {
    const sel = settledPair();
    const ds = run(sel, 20, () => ({ a: -20, b: -16 }));
    const at = ds.findIndex((d) => d.switched);
    assert.equal(at, 7, 'switch on block 8 = 160 ms, the first block boundary >= 150 ms');
    assert.equal(sel.active, 'b');
  });

  test('a burst shorter than 150 ms does not switch, even when much louder', () => {
    const sel = settledPair();
    let ds = run(sel, 7, () => ({ a: -20, b: -5 })); // 140 ms, +15 dB
    ds = ds.concat(run(sel, 20, () => ({ a: -20, b: -40 })));
    assert.ok(ds.every((d) => !d.switched));
    assert.equal(sel.active, 'a');
  });

  test('default smoothing still switches for a clear 6 dB advantage', () => {
    const sel = new MicSelector();
    sel.addMic('a');
    sel.addMic('b');
    run(sel, 50, () => ({ a: -60, b: -60 }));
    run(sel, 40, () => ({ a: -20, b: -26 }));
    assert.equal(sel.active, 'a');
    const ds = run(sel, 40, () => ({ a: -26, b: -20 }));
    const at = ds.findIndex((d) => d.switched);
    assert.ok(at >= 7 && at <= 12, `switched after ${at + 1} blocks`);
    assert.equal(sel.active, 'b');
  });
});

describe('pauses', () => {
  test('in a pause a noisier mic does not take over from the talker', () => {
    const sel = new MicSelector();
    ['talker', 'noisy'].forEach((id) => sel.addMic(id));
    run(sel, 60, () => ({ talker: -52, noisy: -44 })); // different room tone
    const ds = [];
    for (let i = 0; i < 400; i++) {
      // 300 ms syllables, then a 600 ms phrase pause, repeated
      const talking = i % 45 < 15;
      ds.push(sel.update({ talker: talking ? -18 : -52, noisy: talking ? -24 : -44 }));
    }
    assert.equal(sel.active, 'talker');
    assert.equal(ds.filter((d) => d.switched).length, 1, 'only the first selection');
  });
});

describe('streams arriving at different times', () => {
  test('the nearest phone wins even when its stream is 80 ms out of step with a neighbour', () => {
    const sel = new MicSelector();
    ['near', 'neighbour'].forEach((id) => sel.addMic(id));
    run(sel, 60, () => ({ near: -55, neighbour: -55 }));
    // the neighbour was active (it spoke last)
    run(sel, 30, () => ({ near: -40, neighbour: -18 }));
    run(sel, 30, () => ({ near: -55, neighbour: -55 }));
    assert.equal(sel.active, 'neighbour');
    // the talker at 'near' speaks in 120 ms syllables with 60 ms gaps; the
    // neighbour hears the same speech 5 dB down but 80 ms (4 blocks) later,
    // so 'near' is never 4 dB ahead for 150 ms in one go
    const syl = (i) => i >= 0 && i % 9 < 6;
    let at = -1;
    for (let i = 0; i < 100 && at < 0; i++) {
      const d = sel.update({ near: syl(i) ? -18 : -55, neighbour: syl(i - 4) ? -23 : -55 });
      if (d.switched) at = i;
    }
    assert.equal(sel.active, 'near');
    assert.ok(at * 20 <= 800, `switched after ${(at + 1) * 20} ms`);
  });
});

describe('hold time', () => {
  test('no second switch within 400 ms of a switch', () => {
    const sel = settledPair();
    let ds = run(sel, 30, () => ({ a: -30, b: -16 }));
    const first = ds.findIndex((d) => d.switched);
    assert.ok(first >= 0);
    assert.equal(sel.active, 'b');
    // `a` is now 14 dB louder from the very next block, for 1 s
    const after = ds.length - first - 1; // blocks already elapsed since the switch
    ds = run(sel, 50, () => ({ a: -10, b: -24 }));
    const second = ds.findIndex((d) => d.switched);
    const msSinceSwitch = (after + second + 1) * DEFAULTS.blockMs;
    assert.equal(sel.active, 'a');
    assert.ok(msSinceSwitch >= DEFAULTS.holdMs, `second switch after ${msSinceSwitch} ms`);
  });

  test('switch happens exactly when the hold expires if the candidate already qualified', () => {
    const sel = settledPair();
    run(sel, 8, () => ({ a: -20, b: -10 }));
    assert.equal(sel.active, 'b'); // switched on the 8th block
    const ds = run(sel, 40, () => ({ a: -5, b: -10 }));
    const at = ds.findIndex((d) => d.switched);
    assert.equal((at + 1) * DEFAULTS.blockMs, DEFAULTS.holdMs);
  });
});

describe('gain ramp', () => {
  test('equal-power crossfade shape', () => {
    let prevIn = -1;
    for (let k = 0; k <= 100; k++) {
      const { gIn, gOut } = equalPowerGains(k / 100);
      assert.ok(Math.abs(gIn * gIn + gOut * gOut - 1) < 1e-12, 'constant power');
      assert.ok(gIn >= prevIn, 'monotonic');
      prevIn = gIn;
    }
    assert.deepEqual(equalPowerGains(0), { gOut: 1, gIn: 0 });
    assert.deepEqual(equalPowerGains(1), { gOut: 0, gIn: 1 });
    const mid = equalPowerGains(0.5);
    assert.ok(Math.abs(mid.gIn - Math.SQRT1_2) < 1e-12);
  });

  test('engine crossfades for exactly rampMs (10 ms = 480 samples at 48 kHz)', () => {
    const eng = new SelectorEngine({ sampleRate: SR });
    eng.addMic('a');
    eng.addMic('b');
    const A = 0.1;
    const B = 0.5;
    const quiet = 0.001;
    const out = new Float32Array(BLOCK);
    const ia = new Float32Array(BLOCK);
    const ib = new Float32Array(BLOCK);
    const step = (va, vb) => {
      ia.fill(va);
      ib.fill(vb);
      eng.process(new Map([['a', ia], ['b', ib]]), null, out);
      return Float32Array.from(out);
    };
    for (let i = 0; i < 50; i++) step(quiet, quiet);
    for (let i = 0; i < 30; i++) step(A, quiet);
    assert.equal(eng.active, 'a');
    // b becomes much louder; record output until the fade is over
    const outs = [];
    for (let i = 0; i < 20; i++) outs.push(...step(A, B));
    assert.equal(eng.active, 'b');
    const mixed = outs.map((y, n) => ({ y, n })).filter(({ y }) => Math.abs(y - Math.fround(A)) > 1e-7 && Math.abs(y - Math.fround(B)) > 1e-7);
    assert.equal(mixed.length, RAMP - 1, 'only the ramp samples (last ramp sample is pure b)');
    const start = mixed[0].n;
    for (let k = 0; k < mixed.length; k++) {
      const { gOut, gIn } = equalPowerGains((k + 1) / RAMP);
      assert.ok(Math.abs(mixed[k].y - (gOut * A + gIn * B)) < 1e-5, `ramp sample ${k}`);
      assert.equal(mixed[k].n, start + k, 'contiguous');
    }
    assert.equal(eng.overlapSamples, RAMP - 1);
  });
});

describe('no-summing invariant', () => {
  test('outside crossfades the output is exactly one mic, bit for bit', () => {
    const rand = rng(7);
    const ids = ['a', 'b', 'c', 'd'];
    const eng = new SelectorEngine({ sampleRate: SR });
    ids.forEach((id) => eng.addMic(id));
    const N = 128;
    const bufs = Object.fromEntries(ids.map((id) => [id, new Float32Array(N)]));
    const out = new Float32Array(N);
    let mixed = 0;
    let total = 0;
    const seconds = 12;
    for (let f = 0; f < (seconds * SR) / N; f++) {
      const t = (f * N) / SR;
      const talker = ids[Math.floor(t / 1.5) % ids.length]; // speech moves every 1.5 s
      for (const id of ids) {
        const amp = id === talker ? 0.3 : 0.03; // others hear the talker 20 dB down
        const b = bufs[id];
        for (let i = 0; i < N; i++) b[i] = (rand() * 2 - 1) * amp * (0.6 + 0.4 * Math.sin(2 * Math.PI * 4 * (t + i / SR)));
      }
      eng.process(new Map(ids.map((id) => [id, bufs[id]])), null, out);
      for (let i = 0; i < N; i++) {
        total++;
        const y = out[i];
        const matches = ids.filter((id) => bufs[id][i] === y).length;
        if (matches !== 1 && y !== 0) mixed++;
      }
    }
    const switches = eng.selector.switchCount;
    assert.ok(switches >= 6, `speech moved, selector switched ${switches} times`);
    assert.ok(mixed <= switches * RAMP, `${mixed} mixed samples for ${switches} switches`);
    // two-mic overlap only inside crossfades (the very first selection is a fade-in from silence)
    assert.equal(eng.overlapSamples, (switches - 1) * (RAMP - 1));
    assert.ok(mixed / total < 0.01);
  });
});

describe('adaptive noise floor', () => {
  test('steady noise is not speech, and the floor tracks it up and down', () => {
    const t = new LevelTracker();
    const rand = rng(3);
    const noisy = (base) => base + (rand() - 0.5) * 2; // +-1 dB block-to-block variation
    for (let i = 0; i < 250; i++) t.update(noisy(-45)); // 5 s
    assert.equal(t.speech, false);
    assert.ok(Math.abs(t.floorDb - -45) < 2, `floor ${t.floorDb}`);

    // noise steps up by 20 dB (a fan turns on): briefly looks like speech...
    for (let i = 0; i < 10; i++) t.update(noisy(-25));
    assert.equal(t.speech, true);
    // ...but the floor rises and it is no longer speech within ~4 s
    let speechBlocks = 0;
    for (let i = 0; i < 500; i++) {
      t.update(noisy(-25));
      if (t.speech && i > 250) speechBlocks++;
    }
    assert.equal(speechBlocks, 0, 'steady louder noise is not speech after adapting');
    assert.ok(Math.abs(t.floorDb - -25) < 2, `floor tracked up to ${t.floorDb}`);

    // noise drops by 30 dB: first assumed to be a stream dropout (1 s),
    // then the floor follows down quickly
    for (let i = 0; i < 50; i++) t.update(noisy(-55));
    assert.ok(t.floorDb > -30, 'a sudden 30 dB drop is first treated as a dropout');
    for (let i = 0; i < 25; i++) t.update(noisy(-55));
    assert.ok(t.floorDb < -50, `floor tracked down to ${t.floorDb}`);
    // a smaller drop (8 dB) is followed at once
    const u = new LevelTracker();
    for (let i = 0; i < 100; i++) u.update(noisy(-40));
    for (let i = 0; i < 25; i++) u.update(noisy(-48));
    assert.ok(u.floorDb < -46, `floor followed an 8 dB drop to ${u.floorDb}`);
  });

  test('speech on top of noise is detected and does not drag the floor up', () => {
    const t = new LevelTracker();
    for (let i = 0; i < 100; i++) t.update(-50);
    let speech = 0;
    for (let i = 0; i < 150; i++) {
      const syllable = i % 15 < 10; // 200 ms on, 100 ms gap
      t.update(syllable ? -25 : -50);
      if (t.speech) speech++;
    }
    assert.ok(speech > 130, `speech flagged in ${speech}/150 blocks`);
    assert.ok(t.floorDb < -46, `floor stayed low (${t.floorDb})`);
  });

  test('digital silence (no packets yet, muted track) never drags the floor down', () => {
    const t = new LevelTracker();
    for (let i = 0; i < 50; i++) t.update(-120); // stream not flowing yet
    assert.equal(t.floorDb, null);
    for (let i = 0; i < 5; i++) t.update(-32); // steady fan noise arrives
    assert.equal(t.speech, false, 'first real noise is the floor, not speech');
    assert.ok(Math.abs(t.floorDb - -32) < 0.5);
    for (let i = 0; i < 100; i++) t.update(-120); // phone muted (zeros)
    assert.ok(Math.abs(t.floorDb - -32) < 0.5, 'floor kept through the mute');
    t.update(-32);
    assert.equal(t.speech, false, 'unmuting into the same noise is not speech');
  });

  test('a stream that starts quietly and then settles is not mistaken for speech', () => {
    const t = new LevelTracker();
    for (let i = 0; i < 10; i++) t.update(-120); // not flowing yet
    for (let i = 0; i < 10; i++) t.update(-45); // codec / jitter buffer settling
    let speech = 0;
    for (let i = 0; i < 200; i++) {
      t.update(-32); // the real, steady room noise
      if (t.speech) speech++;
    }
    assert.equal(speech, 0);
  });

  test('a stream hiccup (concealment fading out) does not drag the floor down', () => {
    const t = new LevelTracker();
    const rand = rng(9);
    for (let i = 0; i < 150; i++) t.update(-30 + (rand() - 0.5)); // fan noise, adapted
    for (let i = 0; i < 15; i++) t.update(-55 - i); // 300 ms stall: concealment fades out
    let lastSpeech = -1;
    let lastOver = -1;
    for (let i = 0; i < 150; i++) {
      t.update(-30 + (rand() - 0.5)); // the same noise is back
      if (t.speech) lastSpeech = i;
      if (t.over) lastOver = i;
    }
    assert.ok(t.floorDb > -32, `floor kept through the hiccup (${t.floorDb})`);
    assert.equal(lastOver, -1, 'never a switch candidate');
    assert.equal(lastSpeech, -1, 'never speech');
  });

  test('a mic that has never had signal is not a fallback choice', () => {
    const sel = new MicSelector({ smoothingMs: 0 });
    ['talker', 'dead', 'other'].forEach((id) => sel.addMic(id));
    run(sel, 50, () => ({ talker: -60, dead: -120, other: -55 }));
    sel.update({ talker: -20, dead: -120, other: -55 });
    assert.equal(sel.active, 'talker');
    run(sel, 10, () => ({ talker: -60, dead: -120, other: -55 }));
    sel.removeMic('talker');
    assert.equal(sel.active, 'other');
  });

  test('when the active mic drops between words, the mic that heard the talker best takes over', () => {
    const sel = new MicSelector({ smoothingMs: 0 });
    ['near', 'mid', 'far', 'quietest'].forEach((id) => sel.addMic(id));
    run(sel, 50, () => ({ near: -60, mid: -60, far: -60, quietest: -80 }));
    run(sel, 30, () => ({ near: -20, mid: -26, far: -32, quietest: -80 }));
    assert.equal(sel.active, 'near');
    run(sel, 20, () => ({ near: -60, mid: -60, far: -60, quietest: -80 })); // a pause
    sel.removeMic('near');
    assert.equal(sel.active, 'mid', 'not the quietest floor: the one that heard the talker best');
  });

  test('the selector prefers a quiet talker over a louder steady noise source', () => {
    const sel = new MicSelector();
    sel.addMic('talker');
    sel.addMic('fan');
    for (let i = 0; i < 100; i++) sel.update({ talker: -60, fan: -30 });
    const seen = new Set();
    for (let i = 0; i < 200; i++) {
      const syllable = i % 15 < 10;
      sel.update({ talker: syllable ? -36 : -60, fan: -30 });
      if (sel.active) seen.add(sel.active);
    }
    assert.deepEqual([...seen], ['talker']);
  });
});

describe('dropping a mic', () => {
  test('removing the active mic moves on immediately and output continues', () => {
    const eng = new SelectorEngine({ sampleRate: SR });
    ['a', 'b', 'c'].forEach((id) => eng.addMic(id));
    const N = 128;
    const rand = rng(11);
    const buf = { a: new Float32Array(N), b: new Float32Array(N), c: new Float32Array(N) };
    const out = new Float32Array(N);
    const fill = (amps) => {
      for (const id of Object.keys(amps)) for (let i = 0; i < N; i++) buf[id][i] = (rand() * 2 - 1) * amps[id];
    };
    for (let f = 0; f < 400; f++) {
      fill({ a: 0.001, b: 0.001, c: 0.001 });
      eng.process(new Map(Object.entries(buf)), null, out);
    }
    for (let f = 0; f < 200; f++) {
      fill({ a: 0.3, b: 0.05, c: 0.001 });
      eng.process(new Map(Object.entries(buf)), null, out);
    }
    assert.equal(eng.active, 'a');

    const d = eng.removeMic('a'); // phone 'a' drops mid-stream (mid-buffer is fine)
    assert.equal(d.switched, true);
    assert.equal(eng.active, 'b', 'b is still speaking (crosstalk) so it takes over');
    let nonZero = 0;
    for (let f = 0; f < 50; f++) {
      fill({ b: 0.05, c: 0.001 });
      eng.process(new Map([['b', buf.b], ['c', buf.c]]), null, out);
      nonZero += out.filter((y) => y !== 0).length;
    }
    assert.ok(nonZero > 50 * N - RAMP, 'output keeps flowing');
    assert.ok(!eng.snapshot().mics.some((m) => m.id === 'a'));
    // the removed mic's samples, if still passed in, are ignored
    fill({ a: 0.9, b: 0.05, c: 0.001 });
    eng.process(new Map(Object.entries(buf)), null, out);
    assert.ok(out.every((y, i) => y === buf.b[i]));
  });

  test('removing a non-active mic changes nothing; removing the last mic gives silence', () => {
    const sel = new MicSelector({ smoothingMs: 0 });
    sel.addMic('a');
    sel.addMic('b');
    run(sel, 60, () => ({ a: -60, b: -60 })); // past the 1 s warm-up
    sel.update({ a: -20, b: -60 });
    assert.equal(sel.removeMic('b'), null);
    assert.equal(sel.active, 'a');
    const d = sel.removeMic('a');
    assert.equal(d.active, null);
    assert.equal(sel.removeMic('zzz'), null);
  });

  test('removing a mic during a crossfade is safe', () => {
    const eng = new SelectorEngine({ sampleRate: SR });
    eng.addMic('a');
    eng.addMic('b');
    const N = 64;
    const a = new Float32Array(N);
    const b = new Float32Array(N);
    const out = new Float32Array(N);
    let f = 0;
    const go = (va, vb, map) => {
      a.fill(va);
      b.fill(vb);
      eng.process(map ?? new Map([['a', a], ['b', b]]), null, out);
      f++;
    };
    for (let i = 0; i < 1000; i++) go(0.001, 0.001);
    for (let i = 0; i < 300; i++) go(0.2, 0.001);
    while (!eng.fade) go(0.2, 0.9);
    eng.removeMic('a');
    go(0, 0.9, new Map([['b', b]]));
    for (let i = 0; i < 20; i++) go(0, 0.9, new Map([['b', b]]));
    assert.equal(eng.active, 'b');
    assert.ok(out.every((y) => y === Math.fround(0.9)));
  });
});

describe('all silent', () => {
  test('nothing selected and exact silence out while everyone is silent', () => {
    const eng = new SelectorEngine({ sampleRate: SR });
    ['a', 'b', 'c'].forEach((id) => eng.addMic(id));
    const z = new Float32Array(BLOCK);
    const out = new Float32Array(BLOCK).fill(1);
    for (let i = 0; i < 250; i++) {
      eng.process(new Map([['a', z], ['b', z], ['c', z]]), null, out);
      assert.ok(out.every((y) => y === 0));
    }
    assert.equal(eng.active, null);
    assert.equal(eng.selector.switchCount, 0);
  });

  test('after speech stops the last talker stays selected (no hunting)', () => {
    const sel = new MicSelector();
    ['a', 'b', 'c'].forEach((id) => sel.addMic(id));
    run(sel, 50, () => ({ a: -60, b: -62, c: -58 }));
    run(sel, 50, () => ({ a: -20, b: -30, c: -32 }));
    assert.equal(sel.active, 'a');
    const ds = run(sel, 500, () => ({ a: -60, b: -62, c: -58 }));
    assert.ok(ds.every((d) => !d.switched));
    assert.equal(sel.active, 'a');
  });
});

describe('mute', () => {
  test('a muted mic is never selected; muting the active mic switches at once', () => {
    const sel = new MicSelector({ smoothingMs: 0 });
    ['a', 'b'].forEach((id) => sel.addMic(id));
    run(sel, 60, () => ({ a: -60, b: -60 })); // past the 1 s warm-up
    sel.setMuted('b', true);
    run(sel, 20, () => ({ a: -60, b: -10 }));
    assert.equal(sel.active, null);
    sel.update({ a: -20, b: -10 });
    assert.equal(sel.active, 'a');
    sel.setMuted('b', false);
    sel.setMuted('a', true);
    const d = sel.update({ a: -20, b: -10 });
    assert.equal(d.switched, true);
    assert.equal(d.reason, 'muted');
    assert.equal(sel.active, 'b');
  });
});

describe('half-duplex gate', () => {
  function gateRig(opts) {
    const eng = new SelectorEngine({ sampleRate: SR, ...opts });
    eng.addMic('a');
    const N = 480; // 10 ms
    const a = new Float32Array(N);
    const far = new Float32Array(N);
    const out = new Float32Array(N);
    const rand = rng(5);
    const step = (micAmp, farAmp) => {
      for (let i = 0; i < N; i++) {
        a[i] = (rand() * 2 - 1) * micAmp;
        far[i] = (rand() * 2 - 1) * farAmp;
      }
      eng.process(new Map([['a', a]]), far, out);
      return { rms: levelDb(out), a };
    };
    for (let i = 0; i < 100; i++) step(0.001, 0.0001);
    for (let i = 0; i < 20; i++) step(0.2, 0.0001);
    assert.equal(eng.active, 'a');
    return { eng, step, out };
  }

  test('far-end speech gates the mics, with ramp and echo-tail hangover', () => {
    const { eng, step, out } = gateRig();
    let r = step(0.2, 0.0001);
    assert.ok(out.every((y, i) => y === r.a[i]), 'open: output = active mic');
    for (let i = 0; i < 6; i++) step(0.2, 0.3); // far end talks
    assert.equal(eng.gated, true);
    r = step(0.2, 0.3);
    assert.ok(out.every((y) => y === 0), 'gated output is silent after the ramp');
    // far end stops; mics stay gated for the hangover, then reopen
    let reopenedAfterMs = null;
    for (let i = 0; i < 60; i++) {
      step(0.2, 0.0001);
      if (!eng.gated && reopenedAfterMs === null) reopenedAfterMs = (i + 1) * 10;
    }
    assert.ok(reopenedAfterMs >= DEFAULTS.farEndHangoverMs, `reopened after ${reopenedAfterMs} ms`);
    r = step(0.2, 0.0001);
    assert.ok(out.every((y, i) => y === r.a[i]));
  });

  test('headphones mode and force-open never gate; force-gated always gates', () => {
    const { eng, step, out } = gateRig();
    eng.setDuplex('headphones');
    for (let i = 0; i < 10; i++) step(0.2, 0.3);
    assert.equal(eng.gated, false);
    eng.setDuplex('half');
    eng.setGateMode('open');
    for (let i = 0; i < 10; i++) step(0.2, 0.3);
    assert.equal(eng.gated, false);
    eng.setGateMode('gated');
    for (let i = 0; i < 10; i++) step(0.2, 0.0001);
    assert.equal(eng.gated, true);
    assert.ok(out.every((y) => y === 0));
    assert.throws(() => eng.setGateMode('loud'));
  });
});

describe('ranking by clearness', () => {
  // two phone models: b's microphone is 10 dB more sensitive, so its noise
  // floor and everything it hears are 10 dB higher
  const old = { a: -60, b: -50 };

  function talkNearA(rankBy) {
    const sel = new MicSelector({ smoothingMs: 0, rankBy });
    sel.addMic('a');
    sel.addMic('b');
    run(sel, 60, () => old);
    // the talker is at a: 6 dB more speech there, but b still reads louder
    run(sel, 50, () => ({ a: -30, b: -26 }));
    return sel.active;
  }

  test('a less sensitive phone wins when the talker is nearer to it', () => {
    assert.equal(talkNearA('snr'), 'a');
    assert.equal(talkNearA('level'), 'b', 'plain loudness picks the wrong phone');
  });

  test('a phone in a chatty corner loses to a clear one', () => {
    const sel = new MicSelector({ smoothingMs: 0 });
    sel.addMic('clear');
    sel.addMic('chatty');
    run(sel, 60, () => ({ clear: -65, chatty: -42 }));
    run(sel, 50, () => ({ clear: -34, chatty: -30 }));
    assert.equal(sel.active, 'clear');
  });

  test('talking for a long time does not cost a mic its lead', () => {
    const sel = settledPair();
    run(sel, 400, (i) => ({ a: i % 25 < 20 ? -20 : -50, b: i % 25 < 20 ? -26 : -56 })); // 8 s of speech at a
    assert.equal(sel.active, 'a');
    assert.equal(sel.switchCount, 1);
  });

  test('a loud low thump next to a phone does not win', () => {
    const eng = new SelectorEngine({ sampleRate: SR });
    eng.addMic('talker');
    eng.addMic('thump');
    const r = rng(5);
    const feed = (blocks, talk, thump) => {
      const a = new Float32Array(BLOCK);
      const b = new Float32Array(BLOCK);
      const out = new Float32Array(BLOCK);
      for (let k = 0; k < blocks; k++) {
        for (let i = 0; i < BLOCK; i++) {
          const t = (k * BLOCK + i) / SR;
          a[i] = 0.001 * (r() - 0.5) + talk * Math.sin(2 * Math.PI * 1000 * t);
          b[i] = 0.001 * (r() - 0.5) + thump * Math.sin(2 * Math.PI * 50 * t);
        }
        eng.process(new Map([['talker', a], ['thump', b]]), null, out);
      }
    };
    feed(75, 0, 0);
    feed(50, 0.05, 0.3);
    assert.equal(eng.active, 'talker');
  });

  test('the speech band filter is for measuring only: output is untouched', () => {
    const eng = new SelectorEngine({ sampleRate: SR });
    eng.addMic('a');
    const r = rng(9);
    const x = Float32Array.from({ length: SR * 2 }, (_, i) => (i < SR * 1.2 ? 0.0005 : 0.2) * (r() - 0.5));
    const out = new Float32Array(x.length);
    eng.process(new Map([['a', x]]), null, out);
    assert.equal(eng.active, 'a');
    assert.deepEqual(out.slice(-BLOCK), x.slice(-BLOCK));
  });
});
