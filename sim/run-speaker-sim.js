#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// End-to-end check of "one phone is both the microphone and the speaker":
// the far end must be heard on the chosen phone, nowhere else, and must come
// back by itself after a media drop, a signalling drop and a page reload.
//
//   npm run sim:speaker    (exit code 1 on failure)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { writeAudioSet } from './make-audio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHANNEL = process.env.RR_CHANNEL || 'chromium';
const ARGS = [
  '--autoplay-policy=no-user-gesture-required',
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  '--disable-audio-output',
];
const SPEAKER = 'iPhone';
const OTHER = 'Second phone';
const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), '--http', '--port', '0'], {
  cwd: ROOT,
  stdio: ['ignore', 'pipe', 'inherit'],
});
let browser;
const watchdog = setTimeout(() => finish(new Error('timed out')), 120_000);

function finish(err) {
  clearTimeout(watchdog);
  if (err) console.error('FAIL: simulator error:', err);
  for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.detail}`);
  const failed = results.filter((r) => !r.pass).length;
  console.log(failed || err ? `FAIL: ${failed} of ${results.length} checks failed` : `PASS: all ${results.length} checks passed`);
  server.kill('SIGTERM');
  Promise.race([browser?.close(), sleep(3000)]).finally(() => process.exit(failed || err ? 1 : 0));
}

async function main() {
  const { port } = await new Promise((resolve, reject) => {
    let buf = '';
    server.stdout.on('data', (d) => {
      buf += d;
      const m = /ROOM_RELAY_READY (\{.*\})/.exec(buf);
      if (m) resolve(JSON.parse(m[1]));
    });
    server.on('exit', (code) => reject(new Error(`server exited early (${code})`)));
  });
  const base = `http://127.0.0.1:${port}`;
  const { joinUrl } = await (await fetch(`${base}/api/session`)).json();
  const mic = writeAudioSet(path.join(ROOT, 'sim', '.out', 'audio'), { markers: false }).get('a'); // voice-like, not real speech
  browser = await chromium.launch({ headless: true, channel: CHANNEL, args: [...ARGS, `--use-file-for-fake-audio-capture=${mic}`] });

  const hub = await (await browser.newContext({ acceptDownloads: true })).newPage();
  hub.on('pageerror', (e) => console.log('hub page error:', e.message));
  await hub.goto(`${base}/hub?test=1&ns=1`);
  await hub.waitForFunction(() => window.__rr?.started, null, { polling: 200 });

  // separate contexts: separate storage, like separate phones
  const phones = {};
  for (const name of [SPEAKER, OTHER]) {
    const page = await (await browser.newContext()).newPage();
    page.on('pageerror', (e) => console.log(`${name} page error:`, e.message));
    await page.goto(`${joinUrl}&test=1`);
    await join(page, name);
    phones[name] = page;
  }
  const connected = (n) =>
    hub.waitForFunction((k) => window.__rr.phones().filter((p) => p.conn === 'connected').length === k, n, { polling: 200, timeout: 20000 });
  await connected(2);

  await sleep(1800);
  const raw = await phones[SPEAKER].evaluate(() => window.__phone.processing);
  results.push({ name: 'a microphone-only phone sends plain sound', pass: raw === false, detail: `voice processing: ${raw}` });

  await hub.check('input[name=duplex][value=headphones]'); // the setting for one phone doing both jobs
  await hub.click('#rec');
  await sleep(1000);
  const banner = await Promise.all(Object.values(phones).map((p) => p.evaluate(() => window.__phone.recordingShown)));
  results.push({ name: 'every phone shows that a test recording is running', pass: banner.every(Boolean), detail: String(banner) });

  await hub.evaluate(() => window.__rr.farEndTone(true));
  await hub.selectOption('#speaker-target', { label: `Phone: ${SPEAKER}` });
  await heard('the chosen phone plays the far end');

  await sleep(1800);
  const proc = await phones[SPEAKER].evaluate(() => window.__phone.processing);
  results.push({ name: 'the speaker phone turns its echo cancellation on', pass: proc === true, detail: `voice processing: ${proc}` });

  await phones[SPEAKER].evaluate(() => window.__phone.dropPeer());
  await sleep(2500);
  await heard('far end returns after the audio connection drops');

  await phones[SPEAKER].evaluate(() => window.__phone.dropSocket());
  await sleep(2500);
  await heard('far end returns after the Wi-Fi connection drops');

  await phones[SPEAKER].reload();
  await join(phones[SPEAKER], SPEAKER);
  await heard('far end returns after the phone page is reloaded');

  const banner2 = await phones[SPEAKER].evaluate(() => window.__phone.recordingShown);
  const [dl] = await Promise.all([hub.waitForEvent('download'), hub.click('#rec')]);
  const files = unzip(fs.readFileSync(await dl.path()));
  const wavs = Object.entries(files).filter(([n]) => n.endsWith('.wav'));
  const loud = wavs.map(([n, b]) => `${n} ${peakDb(b).toFixed(0)} dB, ${((b.length - 44) / 2 / b.readUInt32LE(24)).toFixed(1)} s`);
  const want = [`phone ${SPEAKER}.wav`, `phone ${OTHER}.wav`, 'chosen mic.wav', 'final sound.wav', 'far end.wav', 'levels.csv', 'notes.json'];
  results.push({
    name: 'the test recording has one track per phone, all the same length and not silent',
    pass: banner2 && want.every((n) => files[n]) && new Set(wavs.map(([, b]) => b.length)).size === 1 && wavs.every(([, b]) => peakDb(b) > -60),
    detail: loud.join('; '),
  });

  await hub.selectOption('#speaker-target', 'local');
  await sleep(1000);
  const off = await phones[SPEAKER].evaluate(() => window.__phone.playback());
  results.push({ name: 'the phone goes quiet when it is no longer the speaker', pass: !off.audible, detail: JSON.stringify(off) });

  async function heard(name) {
    let on;
    for (let i = 0; i < 40; i++) {
      on = await phones[SPEAKER].evaluate(() => window.__phone.playback());
      if (on.audible) break;
      await sleep(200);
    }
    const other = await phones[OTHER].evaluate(() => window.__phone.playback());
    results.push({ name, pass: on.audible && !other.audible, detail: `${SPEAKER} ${JSON.stringify(on)}; ${OTHER} audible: ${other.audible}` });
  }
}

/** Read a stored (uncompressed) ZIP. */
function unzip(b) {
  const out = {};
  for (let o = 0; b.readUInt32LE(o) === 0x04034b50; ) {
    const size = b.readUInt32LE(o + 18);
    const n = b.readUInt16LE(o + 26);
    const at = o + 30 + n;
    out[b.toString('utf8', o + 30, at)] = b.subarray(at, at + size);
    o = at + size;
  }
  return out;
}

function peakDb(wav) {
  let p = 0;
  for (let i = 44; i + 1 < wav.length; i += 2) p = Math.max(p, Math.abs(wav.readInt16LE(i)));
  return 20 * Math.log10(p / 32768 + 1e-6);
}

async function join(page, name) {
  await page.fill('#name', name);
  await page.click('#start');
  await page.waitForFunction(() => window.__phone?.captureStartMs, null, { polling: 100 });
}

main().then(() => finish(), finish);
