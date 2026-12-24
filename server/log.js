// SPDX-License-Identifier: MIT
// Diagnostic log: one JSON object per line in logs/, on this computer only.
// Never holds audio or the session token.
import fs from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 50 * 1024 * 1024; // a runaway client must not fill the disk

export function createLog(dir) {
  if (!dir) return { file: null, write() {}, close() {} };
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `room-relay-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.jsonl`);
  const out = fs.createWriteStream(file, { flags: 'a' });
  out.on('error', (err) => console.error(`Log file problem: ${err.message}`));
  let bytes = 0;
  return {
    file,
    /** `src` is server, hub or phone; `at` is when it happened (ms). */
    write(src, ev, data = {}, at = Date.now()) {
      if (bytes > MAX_BYTES) return;
      const line = `${JSON.stringify({ t: new Date(at).toISOString(), src, ev, ...data })}\n`;
      bytes += line.length;
      out.write(line);
    },
    close: () => out.end(),
  };
}

/**
 * Clean a batch sent by a page: { src, name, device, now, entries: [{ at, ev, d }] }.
 * Times are corrected for the difference between the phone's clock and ours.
 */
export function readBatch(body, received = Date.now()) {
  if (!body || !Array.isArray(body.entries)) return [];
  const skew = Number.isFinite(body.now) ? received - body.now : 0;
  const text = (v, n) => (typeof v === 'string' ? v.slice(0, n) : undefined);
  return body.entries.slice(0, 500).flatMap((e) => {
    if (!e || typeof e.ev !== 'string') return [];
    let d = e.d && typeof e.d === 'object' ? e.d : {};
    if (JSON.stringify(d).length > 8000) d = { tooLong: true };
    const at = Number.isFinite(e.at) ? Math.min(received, Math.max(0, e.at + skew)) : received;
    return [{ at, ev: e.ev.slice(0, 40), data: { name: text(body.name, 40), device: text(body.device, 64), d } }];
  });
}
