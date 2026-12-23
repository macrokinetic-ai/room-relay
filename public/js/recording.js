// SPDX-License-Identifier: MIT
// Collects a test recording: one aligned mono WAV per track, a CSV with the
// levels the selector saw, and notes, packed into one ZIP file.

export class TestRecording {
  constructor(sampleRate) {
    this.rate = sampleRate;
    this.tracks = new Map(); // key -> { name, frames, parts }
    this.rows = [];
    this.end = 0;
    this.when = new Date();
  }

  get seconds() {
    return this.end / this.rate;
  }

  clock() {
    const s = Math.floor(this.seconds);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  /** Add PCM that starts at frame `start`; gaps are filled with silence. */
  add(key, name, start, pcm) {
    let t = this.tracks.get(key);
    if (!t) this.tracks.set(key, (t = { name, frames: 0, parts: [] }));
    this.pad(t, start);
    // Blobs can live on disk, so long recordings do not fill the memory
    t.parts.push(new Blob([pcm]));
    t.frames += pcm.length;
  }

  pad(t, frame) {
    for (let gap = frame - t.frames; gap > 0; gap -= this.rate) {
      const n = Math.min(gap, this.rate);
      t.parts.push(new Blob([new Int16Array(n)]));
      t.frames += n;
    }
  }

  addLevels(start, { active, gated, mics }) {
    const t = (start / this.rate).toFixed(2);
    for (const m of mics) this.rows.push([t, m.name, m.name === active ? 1 : 0, m.smoothedDb, m.floorDb, m.score, m.speech ? 1 : 0, gated ? 1 : 0]);
  }

  async finish(notes) {
    const stamp = new Date(this.when - this.when.getTimezoneOffset() * 60000).toISOString().slice(0, 16).replace(/[T:]/g, '-');
    const files = [];
    const used = new Set();
    for (const t of this.tracks.values()) {
      this.pad(t, this.end);
      let name = t.name.replace(/[^\p{L}\p{N} _-]/gu, '').trim() || 'track';
      while (used.has(name)) name += ' 2';
      used.add(name);
      files.push({ name: `${name}.wav`, blob: new Blob([wavHeader(t.frames, this.rate), ...t.parts]) });
    }
    const csv = [['seconds', 'phone', 'chosen', 'level_db', 'noise_floor_db', 'score_db', 'speech', 'gated'], ...this.rows];
    files.push({ name: 'levels.csv', blob: new Blob([csv.map((r) => r.map(csvCell).join(',')).join('\n')]) });
    files.push({ name: 'notes.json', blob: new Blob([JSON.stringify({ recorded: this.when.toISOString(), seconds: Math.round(this.seconds), ...notes }, null, 2)]) });
    return { name: `room-relay-test-${stamp}.zip`, blob: await zip(files) };
  }
}

function csvCell(v) {
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function wavHeader(frames, rate) {
  const v = new DataView(new ArrayBuffer(44));
  const w = (o, s) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  w(0, 'RIFF');
  v.setUint32(4, 36 + frames * 2, true);
  w(8, 'WAVEfmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  w(36, 'data');
  v.setUint32(40, frames * 2, true);
  return v.buffer;
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

async function crc32(blob) {
  let c = 0xffffffff;
  for (let o = 0; o < blob.size; o += 1 << 22) {
    for (const b of new Uint8Array(await blob.slice(o, o + (1 << 22)).arrayBuffer())) c = CRC[(c ^ b) & 255] ^ (c >>> 8);
  }
  return ~c >>> 0;
}

/** Minimal ZIP writer (stored, UTF-8 names). */
export async function zip(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = new TextEncoder().encode(f.name);
    const crc = await crc32(f.blob);
    const head = (sig, extra) => {
      const v = new DataView(new ArrayBuffer(extra ? 46 : 30));
      let o = 0;
      const u16 = (x) => (v.setUint16(o, x, true), (o += 2));
      const u32 = (x) => (v.setUint32(o, x, true), (o += 4));
      u32(sig);
      if (extra) u16(20);
      u16(20);
      u16(0x0800);
      u16(0);
      u16(0);
      u16(0x21); // 1980-01-01
      u32(crc);
      u32(f.blob.size);
      u32(f.blob.size);
      u16(name.length);
      u16(0);
      if (extra) {
        u16(0);
        u16(0);
        u16(0);
        u32(0);
        u32(offset);
      }
      return v.buffer;
    };
    central.push(head(0x02014b50, true), name);
    parts.push(head(0x04034b50, false), name, f.blob);
    offset += 30 + name.length + f.blob.size;
  }
  const dir = new Blob(central);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true);
  e.setUint32(12, dir.size, true);
  e.setUint32(16, offset, true);
  return new Blob([...parts, dir, e.buffer], { type: 'application/zip' });
}
