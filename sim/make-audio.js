#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Generates the synthetic phone microphone files used by the simulator.
// Everything is synthesised here (no recordings): voice-like vowel babble
// (additive harmonics shaped by moving formants), a steady fan-like noise,
// digital silence, and an optional identification tone per phone.
//
// Usage: node sim/make-audio.js [outDir] [--no-markers]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DURATION_S,
  MARKER_DBFS,
  MIC_SELF_NOISE_DBFS,
  NOISE,
  PHONES,
  SAMPLE_RATE,
  SEAT_DELAY_S,
  SEAT_LOSS_DB,
  TALKERS,
  VOICE_DBFS,
} from './scenario.js';

const VOICE_MAX_HZ = 2800; // keep 3-5 kHz free for the marker tones
const VOWELS = [
  [730, 1090, 2440], // a
  [530, 1840, 2480], // e
  [270, 2290, 3010], // i
  [570, 840, 2410], // o
  [300, 870, 2240], // u
  [660, 1720, 2410], // ae
];

export function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const dbToAmp = (db) => 10 ** (db / 20);

/** Syllable plan: list of {start, end, vowel, pitch} inside the turns. */
function syllables(turns, rand) {
  const out = [];
  for (const [t0, t1] of turns) {
    let t = t0 + 0.05;
    while (t < t1 - 0.2) {
      const words = 2 + Math.floor(rand() * 4);
      for (let w = 0; w < words && t < t1 - 0.2; w++) {
        const syl = 1 + Math.floor(rand() * 3);
        for (let s = 0; s < syl && t < t1 - 0.2; s++) {
          const d = 0.12 + rand() * 0.14;
          out.push({ start: t, end: t + d, vowel: Math.floor(rand() * VOWELS.length), pitch: 0.92 + rand() * 0.18 });
          t += d + 0.015;
        }
        t += 0.06 + rand() * 0.12; // gap between words
      }
      t += 0.25 + rand() * 0.3; // breath between phrases
    }
  }
  return out;
}

/** Voice-like signal for one talker, normalised to VOICE_DBFS RMS while talking. */
export function synthVoice(talker, n, sr = SAMPLE_RATE) {
  const rand = rng(talker.seed * 7919);
  const plan = syllables(talker.turns, rand);
  const y = new Float32Array(n);
  const maxH = Math.floor(VOICE_MAX_HZ / (talker.f0 * 0.8));
  const phase = new Float64Array(maxH + 1);
  let k = 0;
  let f0phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    while (k < plan.length && plan[k].end < t) k++;
    const s = plan[k];
    if (!s || t < s.start) continue;
    const u = (t - s.start) / (s.end - s.start);
    const env = Math.min(1, u / 0.12, (1 - u) / 0.18);
    const next = plan[k + 1] && plan[k + 1].start - s.end < 0.05 ? plan[k + 1] : s;
    const fa = VOWELS[s.vowel];
    const fb = VOWELS[next.vowel];
    const mix = Math.max(0, (u - 0.6) / 0.4); // glide into the next vowel
    const F = [0, 1, 2].map((j) => fa[j] + (fb[j] - fa[j]) * mix);
    f0phase += 1 / sr;
    const f0 = talker.f0 * s.pitch * (1 + 0.04 * Math.sin(2 * Math.PI * 5 * f0phase) - 0.08 * u);
    let v = 0;
    for (let h = 1; h <= maxH; h++) {
      const fh = h * f0;
      if (fh > VOICE_MAX_HZ) break;
      phase[h] += (2 * Math.PI * fh) / sr;
      if (phase[h] > 2 * Math.PI) phase[h] -= 2 * Math.PI;
      let a = 0;
      for (let j = 0; j < 3; j++) {
        const bw = 80 + 40 * j;
        const d = (fh - F[j]) / bw;
        a += (j === 0 ? 1 : j === 1 ? 0.6 : 0.3) / (1 + d * d);
      }
      a *= 1 / Math.sqrt(h); // glottal source tilt
      a *= Math.min(1, (VOICE_MAX_HZ - fh) / 300); // soft band edge
      v += a * Math.sin(phase[h]);
    }
    y[i] = v * env;
  }
  // normalise RMS over the voiced samples
  let sum = 0;
  let cnt = 0;
  for (let i = 0; i < n; i++) {
    if (y[i] !== 0) {
      sum += y[i] * y[i];
      cnt++;
    }
  }
  const g = dbToAmp(VOICE_DBFS) / Math.sqrt(sum / Math.max(1, cnt));
  for (let i = 0; i < n; i++) y[i] *= g;
  return y;
}

/** Steady fan-like noise: many random sinusoids below VOICE_MAX_HZ. */
export function synthNoise(n, seed, sr = SAMPLE_RATE) {
  const rand = rng(seed);
  const y = new Float32Array(n);
  const parts = [];
  for (let p = 0; p < 160; p++) {
    const f = 60 + rand() * (VOICE_MAX_HZ - 160);
    parts.push({ w: (2 * Math.PI * f) / sr, ph: rand() * 2 * Math.PI, a: 1 / Math.sqrt(f / 60) });
  }
  for (const p of parts) for (let i = 0; i < n; i++) y[i] += p.a * Math.sin(p.w * i + p.ph);
  let sum = 0;
  for (let i = 0; i < n; i++) sum += y[i] * y[i];
  const g = dbToAmp(NOISE.levelDbfs) / Math.sqrt(sum / n);
  for (let i = 0; i < n; i++) y[i] *= g;
  return y;
}

/** Mix what each phone's microphone hears. Returns Map key -> Float32Array. */
export function mixPhones({ markers = true, sr = SAMPLE_RATE, seconds = DURATION_S } = {}) {
  const n = Math.round(seconds * sr);
  const voices = TALKERS.map((t) => ({ t, y: synthVoice(t, n, sr) }));
  const noise = synthNoise(n, 99, sr);
  const out = new Map();
  for (const ph of PHONES) {
    const y = new Float32Array(n);
    if (ph.kind !== 'silence') {
      for (const { t, y: v } of voices) addDelayed(y, v, Math.abs(ph.pos - t.pos), sr);
      addDelayed(y, noise, Math.abs(ph.pos - NOISE.pos), sr);
      const r = rng(1000 + ph.pos);
      const self = dbToAmp(MIC_SELF_NOISE_DBFS) * Math.sqrt(3);
      for (let i = 0; i < n; i++) y[i] += (r() * 2 - 1) * self;
      if (markers && ph.marker) {
        const a = dbToAmp(MARKER_DBFS) * Math.SQRT2;
        const w = (2 * Math.PI * ph.marker) / sr;
        for (let i = 0; i < n; i++) y[i] += a * Math.sin(w * i);
      }
    }
    out.set(ph.key, y);
  }
  return out;
}

function addDelayed(dst, src, seats, sr) {
  const g = dbToAmp(-SEAT_LOSS_DB * seats);
  const d = Math.round(seats * SEAT_DELAY_S * sr);
  for (let i = d; i < dst.length; i++) dst[i] += g * src[i - d];
}

export function encodeWav(samples, sr = SAMPLE_RATE) {
  const buf = Buffer.alloc(44 + samples.length * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples.length * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  }
  return buf;
}

/** Write one WAV per phone into `dir`. Returns Map key -> file path. */
export function writeAudioSet(dir, opts = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const files = new Map();
  for (const [key, y] of mixPhones(opts)) {
    const file = path.join(dir, `phone-${key}${opts.markers === false ? '-clean' : ''}.wav`);
    fs.writeFileSync(file, encodeWav(y));
    files.set(key, file);
  }
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dir = path.resolve(args.find((a) => !a.startsWith('--')) ?? 'sim/.out/audio');
  const files = writeAudioSet(dir, { markers: !args.includes('--no-markers') });
  for (const f of files.values()) console.log(f);
}
