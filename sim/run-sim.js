#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// End-to-end simulator: starts the server, one headless Chrome per phone
// (each with its own synthetic fake microphone file) and a hub page, all
// connected with real WebRTC. Checks selection, disconnect recovery,
// half-duplex gating and that only the selected phone reaches the output.
//
//   npm run sim            run the checks (exit code 1 on failure)
//   npm run sim -- --demo  also record docs/demo.mp4 and docs/demo.gif
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { writeAudioSet } from './make-audio.js';
import { EXPECT, GATE_EXPECT, PHONES, TIMELINE } from './scenario.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'sim', '.out');
const demo = process.argv.includes('--demo');
const verbose = process.argv.includes('--verbose');
const HARD_TIMEOUT_MS = 150_000;
const MAX_SKEW_MS = 150;
const START_ATTEMPTS = 6;
// Full Chromium in new headless mode (installed by `npx playwright install chromium`).
// It behaves like desktop Chrome; the minimal headless shell does not run
// requestAnimationFrame / device enumeration reliably for this workload.
// Set RR_CHANNEL (for example to "chrome") to use an installed browser instead.
const CHANNEL = process.env.RR_CHANNEL || 'chromium';
// No real audio devices are needed (CI machines have none): fake output.
const BASE_ARGS = [
  '--autoplay-policy=no-user-gesture-required',
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  '--disable-audio-output',
];

const log = (...a) => console.log(`[sim ${new Date().toISOString().slice(11, 23)}]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cleanup = [];
let finished = false;

async function main() {
  const watchdog = setTimeout(() => {
    console.error('FAIL: simulator timed out');
    shutdown(1);
  }, HARD_TIMEOUT_MS);
  watchdog.unref();

  log('generating synthetic microphone files');
  const audio = writeAudioSet(path.join(OUT, 'audio'), { markers: !demo });

  log('starting server (HTTP, 127.0.0.1 only)');
  const { port } = await startServer();
  const base = `http://127.0.0.1:${port}`;
  const session = await (await fetch(`${base}/api/session`)).json();

  // ---------- hub ----------
  const hubBrowser = await chromium.launch({
    headless: true,
    channel: CHANNEL,
    args: BASE_ARGS,
  });
  cleanup.push(() => hubBrowser.close());
  const hubCtx = await hubBrowser.newContext({
    viewport: { width: 1280, height: 720 },
    colorScheme: 'dark',
    ...(demo ? { recordVideo: { dir: path.join(OUT, 'video'), size: { width: 1280, height: 720 } } } : {}),
  });
  const videoT0 = Date.now();
  const hub = await hubCtx.newPage();
  hub.on('pageerror', (e) => log('hub page error:', e.message));
  if (verbose) hub.on('console', (m) => log('hub:', m.text()));
  await hub.goto(`${base}/hub?test=1`);
  await hub.waitForFunction(() => window.__rr && window.__rr.started, null, { timeout: 20000, polling: 200 }).catch(async (err) => {
    const why = await hub.evaluate(() => [document.getElementById('engine-state')?.textContent, document.getElementById('start-error')?.textContent]);
    throw new Error(`hub did not start: ${why.join(' / ')} (${err.message})`);
  });
  const markers = Object.fromEntries(PHONES.filter((p) => p.marker).map((p) => [p.name, p.marker]));
  await hub.evaluate((m) => window.__rr.setMarkers(m), markers);
  log('hub running');

  // ---------- phones: one browser process each ----------
  const phones = await Promise.all(
    PHONES.map(async (ph) => {
      const server = await chromium.launchServer({
        headless: true,
    channel: CHANNEL,
        args: [...BASE_ARGS, `--use-file-for-fake-audio-capture=${audio.get(ph.key)}`],
      });
      const browser = await chromium.connect(server.wsEndpoint());
      const page = await browser.newPage();
      page.on('pageerror', (e) => log(`${ph.name} page error:`, e.message));
      const url = new URL(session.joinUrl);
      url.searchParams.set('proc', 'off');
      url.searchParams.set('test', '1');
      await page.goto(url.toString());
      await page.fill('#name', ph.name);
      const rec = { ...ph, server, browser, page, killed: false };
      cleanup.push(async () => {
        if (!rec.killed) await browser.close().catch(() => {});
        await server.close().catch(() => {});
      });
      return rec;
    }),
  );

  // The phones' synthetic files only describe one consistent room if they
  // start playing at (nearly) the same moment, so: warm up each browser's
  // capture stack (the first getUserMedia() is slow on hosted runners), fire
  // the consent taps from inside every page at one shared wall-clock instant
  // (no per-page CDP round trip), and retry if the starts still spread out.
  let starts;
  let skew;
  for (let attempt = 1; ; attempt++) {
    if (attempt > 1) {
      await Promise.all(
        phones.map(async (p) => {
          await p.page.reload();
          await p.page.fill('#name', p.name);
        }),
      );
    }
    await Promise.all(
      phones.map((p) => p.page.evaluate(() => navigator.mediaDevices.getUserMedia({ audio: true }).then((st) => st.getTracks().forEach((t) => t.stop())))),
    );
    const tapAt = Date.now() + 1500;
    await Promise.all(
      phones.map((p) =>
        p.page.evaluate((t) => {
          setTimeout(() => document.getElementById('start').click(), Math.max(0, t - Date.now()));
        }, tapAt),
      ),
    );
    // getUserMedia() resolves asynchronously; wait for every phone's capture start
    await Promise.all(
      phones.map((p) =>
        p.page.waitForFunction(() => window.__phone && window.__phone.captureStartMs, null, { polling: 100, timeout: 30000 }).catch(async () => {
          throw new Error(`${p.name} never started capturing: ${JSON.stringify(await phoneDiag(p))}`);
        }),
      ),
    );
    starts = await Promise.all(phones.map((p) => p.page.evaluate(() => window.__phone.captureStartMs)));
    skew = Math.max(...starts) - Math.min(...starts);
    log(`${phones.length} phones capturing, start skew ${skew} ms (attempt ${attempt})`);
    if (skew <= MAX_SKEW_MS) break;
    if (attempt >= START_ATTEMPTS) {
      throw new Error(`phones started capturing ${skew} ms apart after ${attempt} attempts (max ${MAX_SKEW_MS} ms): the simulated room would not be consistent`);
    }
    log('start skew too large for a consistent simulated room; restarting the phones');
  }
  phones.forEach((p, i) => (p.captureStartMs = starts[i]));
  // Timeline clock = the LAST phone to start: every phone's file is then at
  // most `skew` ahead of it, and the checks shrink their windows by that.
  const ref = Math.max(...starts);
  const fileTime = () => (Date.now() - ref) / 1000;

  await hub.waitForFunction((n) => window.__rr.phones().filter((p) => p.conn === 'connected').length === n, phones.length, { polling: 200,
    timeout: 20000,
  });
  log(`all ${phones.length} phones connected over WebRTC at t=${fileTime().toFixed(1)} s`);
  if (fileTime() > 3.5) log('warning: connection took longer than expected; early checks may be affected');

  let tapT0 = null;
  if (demo) tapT0 = await hub.evaluate(() => window.__rr.startTap());

  // ---------- run the timeline ----------
  const samples = [];
  const events = [];
  const actions = [
    { at: TIMELINE.killAt, run: () => killPhone(phones.find((p) => p.key === TIMELINE.killPhone)) },
    { at: TIMELINE.toneOn, run: () => hub.evaluate(() => window.__rr.farEndTone(true)) },
    { at: TIMELINE.toneOff, run: () => hub.evaluate(() => window.__rr.farEndTone(false)) },
    {
      at: TIMELINE.forceOpenAt,
      run: async () => {
        await hub.evaluate(() => window.__rr.setGateMode('open'));
        await hub.evaluate(() => window.__rr.farEndTone(true));
      },
    },
  ];
  while (fileTime() < TIMELINE.end) {
    const t = fileTime();
    while (actions.length && t >= actions[0].at) {
      const a = actions.shift();
      events.push({ t, what: a.run.toString().slice(0, 60) });
      await a.run();
    }
    const m = await hub.evaluate(() => window.__rr.measure());
    m.ft = (m.t - ref) / 1000;
    m.phoneCount = (await hub.evaluate(() => window.__rr.phones().length)) ?? 0;
    samples.push(m);
    if (verbose && samples.length % 10 === 0) log(`t=${m.ft.toFixed(1)} active=${m.active} gated=${m.gated} out=${m.outputDb.toFixed(1)}`, JSON.stringify(m.markers));
    await sleep(100);
  }
  await hub.evaluate(() => window.__rr.farEndTone(false));
  await hub.evaluate(() => window.__rr.setGateMode('auto'));

  let wavB64 = null;
  if (demo) wavB64 = await hub.evaluate(() => window.__rr.stopTapWavBase64());

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'samples.json'), JSON.stringify({ ref, skew, events, samples }, null, 1));
  if (samples.length < 50) await printDiagnostics(hub, phones, samples, fileTime());

  const results = demo ? [] : evaluate(samples, phones, skew / 1000);
  if (demo) await makeDemo({ hub, hubCtx, videoT0, tapT0, wavB64, ref });
  return results;

  async function killPhone(p) {
    log(`killing ${p.name} (SIGKILL on its browser process)`);
    p.killed = true;
    p.server.process().kill('SIGKILL');
  }
}

// ---------- diagnostics ----------
async function phoneDiag(p) {
  if (p.killed) return { name: p.name, killed: true };
  return p.page
    .evaluate(() => ({
      captureStartMs: window.__phone?.captureStartMs ?? null,
      connection: window.__phone?.connection ?? 'no test hook',
      warnings: window.__phone?.warnings() ?? [],
      consentError: document.getElementById('consent-error')?.textContent || null,
      screen: ['consent', 'live', 'ended'].find((id) => !document.getElementById(id).hidden),
    }))
    .then((d) => ({ name: p.name, ...d }))
    .catch((e) => ({ name: p.name, error: e.message }));
}

async function printDiagnostics(hub, phones, samples, now) {
  console.log(`\nDIAGNOSTIC: only ${samples.length} hub samples collected (timeline clock at ${now.toFixed(1)} s)`);
  const h = await hub
    .evaluate(() => {
      const m = window.__rr.measure();
      return { ctxState: m.ctxState, sinkId: m.sinkId, ctxTime: m.ctxTime, frames: m.frames, active: m.active, outputDb: m.outputDb, phones: window.__rr.phones() };
    })
    .catch((e) => ({ error: e.message }));
  console.log('  hub:', JSON.stringify(h));
  for (const p of phones) console.log('  phone:', JSON.stringify(await phoneDiag(p)));
}

// ---------- checks ----------
function evaluate(samples, phones, skewS) {
  const results = [];
  const check = (name, pass, detail) => results.push({ name, pass, detail });
  const byKey = Object.fromEntries(phones.map((p) => [p.key, p]));
  // phones' files run up to skewS ahead of the timeline clock
  const inWin = (w) => samples.filter((s) => s.ft >= w.from && s.ft <= w.to - skewS);

  // 1. selection follows the talker
  for (const w of EXPECT) {
    const win = inWin(w);
    const want = byKey[w.expect].name;
    const ok = win.filter((s) => s.active === want).length;
    const frac = win.length ? ok / win.length : 0;
    const seen = [...new Set(win.map((s) => s.active))].join(', ');
    check(`selection: ${w.what}`, win.length >= 5 && frac >= 0.9, `${(frac * 100).toFixed(0)}% of ${win.length} samples on ${want} (seen: ${seen})`);
  }
  const wrong = samples.filter((s) => s.active === byKey.d.name || s.active === byKey.e.name);
  check('selection: steady fan noise and the dead mic are never selected', samples.length >= 200 && wrong.length === 0, `${wrong.length} of ${samples.length} samples`);

  // 2. disconnect recovery
  const kill = TIMELINE.killAt;
  const killed = byKey[TIMELINE.killPhone].name;
  const after = samples.filter((s) => s.ft > kill);
  const gone = after.find((s) => s.phoneCount === phones.length - 1 && !s.mics.some((m) => m.name === killed));
  check('disconnect: hub drops the killed phone', !!gone && gone.ft - kill < 3, gone ? `dropped ${(gone.ft - kill).toFixed(2)} s after the kill` : 'never dropped');
  const near = samples.filter((s) => s.ft > kill - 1 && s.ft < kill + 3);
  let monotonic = true;
  for (let i = 1; i < near.length; i++) if (near[i].frames <= near[i - 1].frames) monotonic = false;
  const span = near.length > 1 ? near[near.length - 1] : null;
  const rate = span ? (span.frames - near[0].frames) / (span.ctxTime - near[0].ctxTime) : 0;
  check(
    'disconnect: output graph keeps running through the drop',
    monotonic && near.every((s) => s.ctxState === 'running') && rate > 44000,
    `selector processed ${rate.toFixed(0)} samples/s across the drop, context ${[...new Set(near.map((s) => s.ctxState))].join('/')}`,
  );
  const post = inWin({ from: kill + 1, to: kill + 2.8 });
  const loud = post.filter((s) => s.outputDb > -45).length;
  check('disconnect: audio keeps flowing after the drop', post.length > 0 && loud / post.length > 0.8, `${loud}/${post.length} samples above -45 dBFS`);

  // 3. only the selected phone reaches the output (marker tones)
  const steady = [];
  // skip samples whose 170 ms analyser window may span a switch
  const settled = samples.filter((s, i) => i >= 3 && !s.fading && samples[i - 3].switches === s.switches);
  for (const w of EXPECT) steady.push(...settled.filter((s) => s.ft >= w.from && s.ft <= w.to - skewS && !s.gated && s.active === byKey[w.expect].name));
  // Reference = the typical level of the selected phone's own marker. Every
  // other marker must stay 30 dB below it. (Comparing with the same sample's
  // own marker would make one weak sample, e.g. a codec hiccup on the
  // selected phone, look like a leak.)
  const owns = steady.map((s) => s.markers[s.active]).filter(Number.isFinite).sort((a, b) => a - b);
  const ref = owns.length ? owns[Math.floor(owns.length / 2)] : -Infinity;
  let leaks = 0;
  let absent = 0;
  let loudestOther = -Infinity;
  for (const s of steady) {
    if (!(s.markers[s.active] > -75)) absent++;
    for (const [name, db] of Object.entries(s.markers)) {
      if (name === s.active) continue;
      loudestOther = Math.max(loudestOther, db);
      if (db > ref - 30) leaks++;
    }
  }
  check(
    'output: only the selected phone is audible (marker tones)',
    steady.length >= 40 && leaks === 0 && absent === 0,
    `${steady.length} samples; selected marker typically ${ref.toFixed(1)} dB, missing in ${absent}; ` +
      `other markers within 30 dB of it in ${leaks}; loudest other ${loudestOther.toFixed(1)} dB (separation ${(ref - loudestOther).toFixed(1)} dB)`,
  );
  const overlapMax = Math.max(...samples.map((s) => s.overlapSamples));
  const switches = Math.max(...samples.map((s) => s.switches));
  check('output: mics overlap only inside crossfades', switches >= 4 && overlapMax <= switches * 480, `${overlapMax} overlapping samples over ${switches} switches (<= 480 each)`);

  // 4. half-duplex gating
  for (const g of GATE_EXPECT) {
    const win = inWin(g);
    const good = win.filter((s) => s.gated === g.gated && (g.gated ? s.outputDb < -80 : s.outputDb > -60)).length;
    check(`gating: ${g.what}`, win.length >= 5 && good / win.length >= 0.9, `${good}/${win.length} samples`);
  }
  return results;
}

// ---------- demo recording ----------
async function makeDemo({ hub, hubCtx, videoT0, tapT0, wavB64, ref }) {
  const video = hub.video();
  await hubCtx.close();
  const webm = await video.path();
  const wav = path.join(OUT, 'hub-output.wav');
  fs.writeFileSync(wav, Buffer.from(wavB64, 'base64'));
  const docs = path.join(ROOT, 'docs');
  // clip: from 0.5 s before A starts talking (file time 2.5 s), 30 s long
  const clipStartVideo = (ref - videoT0) / 1000 + 2.5;
  let clipStartAudio = (ref - tapT0) / 1000 + 2.5;
  const dur = 30;
  // The recorder starts a little after the page is created, so wall-clock
  // offsets are approximate. Align on an event visible in both: the moment
  // the mics are gated (warning chip appears / output goes silent).
  const tv = videoGateTime(webm);
  const ta = audioGateTime(wav, (ref - tapT0) / 1000 + TIMELINE.toneOn - 1);
  if (tv !== null && ta !== null) {
    const UI_LAG = 0.1; // the dashboard redraws at ~15 Hz from ~60 ms snapshots
    clipStartAudio = clipStartVideo + ta - (tv - UI_LAG);
    log(`A/V aligned on the gate event (video ${tv.toFixed(2)} s, audio ${ta.toFixed(2)} s)`);
  } else log('warning: could not find the gate event; using wall-clock alignment');
  log(`muxing demo: video from ${clipStartVideo.toFixed(2)} s, audio from ${clipStartAudio.toFixed(2)} s`);
  const ff = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { stdio: 'inherit' });
  ff([
    '-ss', clipStartVideo.toFixed(3), '-t', String(dur), '-i', webm,
    '-ss', Math.max(0, clipStartAudio).toFixed(3), '-t', String(dur), '-i', wav,
    '-map', '0:v', '-map', '1:a',
    '-vf', 'fps=25,scale=1280:720,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '28', '-tune', 'stillimage',
    '-af', 'loudnorm=I=-18:TP=-2:LRA=11',
    '-c:a', 'aac', '-b:a', '96k', '-ar', '48000',
    '-movflags', '+faststart', '-shortest',
    path.join(docs, 'demo.mp4'),
  ]);
  const palette = path.join(OUT, 'palette.png');
  ff(['-ss', clipStartVideo.toFixed(3), '-t', String(dur), '-i', webm, '-vf', 'fps=8,scale=900:-1:flags=lanczos,palettegen=max_colors=64', palette]);
  ff([
    '-ss', clipStartVideo.toFixed(3), '-t', String(dur), '-i', webm, '-i', palette,
    '-lavfi', 'fps=8,scale=900:-1:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=4',
    path.join(docs, 'demo.gif'),
  ]);
  log('wrote docs/demo.mp4 and docs/demo.gif');
}

/** First time (s) the amber "Gated" chip shows in the header of the video. */
function videoGateTime(webm) {
  const W = 640;
  const H = 28;
  const vf = `fps=20,crop=1280:56:0:0,scale=${W}:${H}:flags=neighbor`; // neighbor: keep pure text colours
  const raw = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', webm, '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 29 });
  const frame = W * H * 3;
  for (let k = 0; k < raw.length / frame; k++) {
    let n = 0;
    for (let i = k * frame; i < (k + 1) * frame; i += 3) if (raw[i] > 170 && raw[i + 1] > 110 && raw[i + 1] < 200 && raw[i + 2] < 110) n++;
    if (n > 6) return k / 20;
  }
  return null;
}

/** First time (s) after `from` where the 16-bit mono WAV is silent for 0.5 s. */
function audioGateTime(wav, from) {
  const b = fs.readFileSync(wav);
  const sr = b.readUInt32LE(24);
  const n = (b.length - 44) / 2;
  let run = 0;
  for (let i = Math.max(0, Math.round(from * sr)); i < n; i++) {
    if (Math.abs(b.readInt16LE(44 + i * 2)) <= 2) {
      if (++run >= sr / 2) return (i - run + 1) / sr;
    } else run = 0;
  }
  return null;
}

// ---------- server ----------
function startServer() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), '--http', '--port', '0'], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    cleanup.push(() => child.kill('SIGTERM'));
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      const m = /ROOM_RELAY_READY (\{.*\})/.exec(buf);
      if (m) resolve(JSON.parse(m[1]));
    });
    child.stderr.on('data', (d) => process.stderr.write(d));
    child.on('exit', (code) => reject(new Error(`server exited early (${code})`)));
  });
}

async function shutdown(code) {
  if (finished) return;
  finished = true;
  for (const fn of cleanup.reverse()) {
    try {
      await Promise.race([fn(), sleep(3000)]);
    } catch {
      // best effort
    }
  }
  process.exit(code);
}

main()
  .then(async (results) => {
    if (demo) return shutdown(0);
    const failed = results.filter((r) => !r.pass);
    console.log('\n==================== room-relay simulator ====================');
    for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.detail}`);
    console.log('==============================================================');
    console.log(failed.length ? `FAIL: ${failed.length} of ${results.length} checks failed` : `PASS: all ${results.length} checks passed`);
    await shutdown(failed.length ? 1 : 0);
  })
  .catch(async (err) => {
    console.error('FAIL: simulator error:', err);
    await shutdown(1);
  });
