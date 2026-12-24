#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// End-to-end check of "one phone is both the microphone and the speaker":
// the far end must be heard on the chosen phone, nowhere else, and must come
// back by itself after a media drop, a signalling drop and a page reload.
//
//   npm run sim:speaker    (exit code 1 on failure)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'room-relay-'));
const LOGS = path.join(TMP, 'logs');
const server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), '--http', '--port', '0'], {
  cwd: ROOT,
  env: { ...process.env, LOG_DIR: LOGS, RECORDINGS_DIR: path.join(TMP, 'recordings') },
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
  if (!failed && !err) fs.rmSync(TMP, { recursive: true, force: true });
  else console.log(`log kept in ${TMP}`);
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

  const hub = await (await browser.newContext()).newPage();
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

  // the setting for one phone doing both jobs
  await inSettings(hub, () => hub.check('input[name=duplex][value=headphones]'));
  await hub.click('#rec');
  await sleep(1000);
  const banner = await Promise.all(Object.values(phones).map((p) => p.evaluate(() => window.__phone.recordingShown)));
  results.push({ name: 'every phone shows that a test recording is running', pass: banner.every(Boolean), detail: String(banner) });

  await hub.evaluate(() => window.__rr.farEndTone(true));
  await inSettings(hub, () => hub.selectOption('#speaker-target', { label: `Phone: ${SPEAKER}` }));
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
  await hub.click('#rec');
  await hub.waitForFunction(() => /^Saved: /.test(document.getElementById('rec-note').textContent), null, { polling: 100, timeout: 20000 });
  const zipFile = (await hub.textContent('#rec-note')).replace('Saved: ', '');
  const files = unzip(fs.readFileSync(zipFile));
  const wavs = Object.entries(files).filter(([n]) => n.endsWith('.wav'));
  const loud = wavs.map(([n, b]) => `${n} ${peakDb(b).toFixed(0)} dB, ${((b.length - 44) / 2 / b.readUInt32LE(24)).toFixed(1)} s`);
  const want = [`phone ${SPEAKER}.wav`, `phone ${OTHER}.wav`, 'chosen mic.wav', 'final sound.wav', 'far end.wav', 'levels.csv', 'notes.json'];
  results.push({
    name: 'the test recording has one track per phone, all the same length and not silent',
    pass: banner2 && want.every((n) => files[n]) && new Set(wavs.map(([, b]) => b.length)).size === 1 && wavs.every(([, b]) => peakDb(b) > -60),
    detail: loud.join('; '),
  });

  await sleep(2500); // the pages send their log every second
  const logText = fs.readdirSync(LOGS).map((f) => fs.readFileSync(path.join(LOGS, f), 'utf8')).join('');
  const lines = logText.trim().split('\n').map((l) => JSON.parse(l));
  const has = (src, ev) => lines.some((l) => l.src === src && l.ev === ev);
  const missing = [
    ['server', 'started'], ['server', 'phone-joined'], ['server', 'socket-closed'], ['server', 'recording-saved'],
    ['phone', 'page-loaded'], ['phone', 'mic-open'], ['phone', 'connection'], ['phone', 'stats'], ['phone', 'speaker-role'], ['phone', 'socket-down'],
    ['hub', 'hub-running'], ['hub', 'chosen-mic'], ['hub', 'stats'],
  ].filter(([s, e]) => !has(s, e));
  const secret = new URL(joinUrl).searchParams.get('t');
  const errors = lines.filter((l) => /error|reject|failed/.test(l.ev));
  results.push({
    name: 'the log tells the whole story, without errors or the session code',
    pass: !missing.length && !errors.length && !logText.includes(secret),
    detail: `${lines.length} lines; missing: ${JSON.stringify(missing)}; errors: ${JSON.stringify(errors).slice(0, 600)}; code leaked: ${logText.includes(secret)}`,
  });

  // the computer mutes and unmutes a phone; the phone can undo it, and both screens agree
  const card = hub.locator('#phones li', { hasText: OTHER });
  const phoneMuted = () => phones[OTHER].evaluate(() => ({ state: document.getElementById('live').dataset.state, notes: document.getElementById('notes').textContent, button: document.getElementById('mute').textContent }));
  await card.locator('.mute').click();
  await hub.waitForFunction((n) => [...document.querySelectorAll('#phones li')].find((li) => li.textContent.includes(n))?.dataset.state === 'muted', OTHER, { polling: 100, timeout: 5000 }).catch(() => {});
  const m1 = await phoneMuted();
  const hubSays = await card.locator('.mute').textContent();
  await card.locator('.mute').click();
  await sleep(800);
  const m2 = await phoneMuted();
  await card.locator('.mute').click();
  await sleep(800);
  await phones[OTHER].click('#mute'); // unmuted on the phone itself
  await sleep(800);
  const m3 = await phoneMuted();
  const hubState = await card.getAttribute('data-state');
  results.push({
    name: 'the computer can mute and unmute a phone, and the phone can undo it',
    pass: m1.state === 'muted' && /from the computer/.test(m1.notes) && hubSays === 'Unmute' && m2.state !== 'muted' && m3.state !== 'muted' && hubState !== 'muted',
    detail: JSON.stringify({ m1, hubSays, m2, m3, hubState }),
  });

  await inSettings(hub, () => hub.selectOption('#speaker-target', 'all'));
  await sleep(2500);
  const both = await Promise.all(Object.values(phones).map((p) => p.evaluate(() => window.__phone.playback())));
  results.push({ name: 'with "All phones" every phone plays the far end', pass: both.every((x) => x.audible), detail: JSON.stringify(both) });

  await inSettings(hub, () => hub.selectOption('#far-source', 'test-voice'));
  await sleep(2500);
  const tv = await Promise.all(Object.values(phones).map((p) => p.evaluate(() => window.__phone.playback())));
  results.push({ name: 'the test voice plays on the phones without a meeting', pass: tv.every((x) => x.audible), detail: JSON.stringify(tv) });

  await inSettings(hub, () => hub.selectOption('#speaker-target', 'local'));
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

async function inSettings(hub, change) {
  await hub.click('#open-settings');
  await change();
  await hub.click('#close-settings');
}

async function join(page, name) {
  await page.fill('#name', name);
  await page.click('#start');
  await page.waitForFunction(() => window.__phone?.captureStartMs, null, { polling: 100 });
}

main().then(() => finish(), finish);
