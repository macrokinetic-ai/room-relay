// SPDX-License-Identifier: MIT
// Opus SDP munging shared by the phone and hub pages (and the unit tests).
// Pure string handling, no DOM.

/** Mono speech settings for one meeting-room mic. */
export const OPUS_PARAMS = Object.freeze({
  minptime: 10,
  useinbandfec: 1, // in-band forward error correction for Wi-Fi loss
  usedtx: 0, // keep a constant stream; DTX gaps would confuse level analysis
  stereo: 0,
  'sprop-stereo': 0,
  maxaveragebitrate: 32000, // 32 kbps mono Opus: fullband speech
});

/**
 * Rewrite (or add) the a=fmtp line of every Opus payload type so that it
 * carries `params`. Other codecs and lines are left untouched.
 */
export function mungeOpus(sdp, params = OPUS_PARAMS) {
  const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(/\r?\n/);
  const opusPts = new Set();
  for (const line of lines) {
    const m = /^a=rtpmap:(\d+) opus\/48000/i.exec(line);
    if (m) opusPts.add(m[1]);
  }
  if (opusPts.size === 0) return sdp;

  const seenFmtp = new Set();
  const out = [];
  for (const line of lines) {
    const f = /^a=fmtp:(\d+) (.*)$/.exec(line);
    if (f && opusPts.has(f[1])) {
      seenFmtp.add(f[1]);
      out.push(`a=fmtp:${f[1]} ${formatParams({ ...parseParams(f[2]), ...params })}`);
      continue;
    }
    out.push(line);
  }
  // add an fmtp line right after the rtpmap for any Opus PT that had none
  const result = [];
  for (const line of out) {
    result.push(line);
    const m = /^a=rtpmap:(\d+) opus\/48000/i.exec(line);
    if (m && !seenFmtp.has(m[1])) result.push(`a=fmtp:${m[1]} ${formatParams(params)}`);
  }
  return result.join(eol);
}

/** Read the Opus fmtp parameters from an SDP (first Opus PT). */
export function opusParams(sdp) {
  const pt = /a=rtpmap:(\d+) opus\/48000/i.exec(sdp)?.[1];
  if (!pt) return null;
  const line = new RegExp(`a=fmtp:${pt} (.*)`).exec(sdp);
  return line ? parseParams(line[1].trim()) : {};
}

function parseParams(s) {
  const o = {};
  for (const part of s.split(';')) {
    const [k, ...v] = part.split('=');
    if (k.trim()) o[k.trim()] = v.join('=').trim();
  }
  return o;
}

function formatParams(o) {
  return Object.entries(o)
    .map(([k, v]) => `${k}=${v}`)
    .join(';');
}
