// SPDX-License-Identifier: MIT
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OPUS_PARAMS, mungeOpus, opusParams } from '../lib/sdp.js';

const OFFER = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0',
  'a=rtpmap:111 opus/48000/2',
  'a=rtcp-fb:111 transport-cc',
  'a=fmtp:111 minptime=10;useinbandfec=1;stereo=1',
  'a=rtpmap:63 red/48000/2',
  'a=fmtp:63 111/111',
  'a=rtpmap:9 G722/8000',
  'a=rtpmap:0 PCMU/8000',
  '',
].join('\r\n');

test('Opus fmtp gets mono, FEC and a bitrate cap; other codecs untouched', () => {
  const out = mungeOpus(OFFER);
  const p = opusParams(out);
  assert.equal(p.stereo, '0');
  assert.equal(p['sprop-stereo'], '0');
  assert.equal(p.useinbandfec, '1');
  assert.equal(p.maxaveragebitrate, String(OPUS_PARAMS.maxaveragebitrate));
  assert.match(out, /a=fmtp:63 111\/111\r\n/);
  assert.ok(out.includes('\r\n') && !/[^\r]\n/.test(out), 'keeps CRLF line endings');
  assert.equal(out.match(/a=fmtp:111 /g).length, 1);
});

test('an fmtp line is added when the Opus payload has none', () => {
  const sdp = OFFER.replace('a=fmtp:111 minptime=10;useinbandfec=1;stereo=1\r\n', '');
  const out = mungeOpus(sdp);
  assert.match(out, /a=rtpmap:111 opus\/48000\/2\r\na=fmtp:111 /);
  assert.equal(opusParams(out).stereo, '0');
});

test('munging is idempotent and SDP without Opus is returned as is', () => {
  const once = mungeOpus(OFFER);
  assert.equal(mungeOpus(once), once);
  const noOpus = 'v=0\r\nm=audio 9 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n';
  assert.equal(mungeOpus(noOpus), noOpus);
});
