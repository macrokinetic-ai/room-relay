// SPDX-License-Identifier: MIT
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { loadConfig } from '../server/config.js';
import { CertError, createRoomRelayServer, isLoopback, tokensEqual } from '../server/app.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'room-relay-test-'));
let relay;
let base;

before(async () => {
  relay = createRoomRelayServer(loadConfig(['--http', '--port', '0'], { LOG_DIR: path.join(TMP, 'logs'), RECORDINGS_DIR: path.join(TMP, 'recordings') }));
  const addr = await relay.listen();
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await relay.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

function open(onMessage) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    const msgs = [];
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      msgs.push(m);
      onMessage?.(m);
    });
    ws.on('open', () => resolve({ ws, msgs }));
    ws.on('error', reject);
  });
}

const closeCode = (ws) => new Promise((r) => ws.on('close', (code) => r(code)));
const waitFor = async (fn, ms = 2000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout');
};

test('session endpoint gives a random token and a QR join link', async () => {
  const s = await (await fetch(`${base}/api/session`)).json();
  assert.ok(s.token.length >= 20);
  assert.ok(s.joinUrl.startsWith('http://127.0.0.1:'));
  assert.ok(s.joinUrl.endsWith(`/phone?t=${encodeURIComponent(s.token)}`));
  assert.match(s.qrSvg, /^<svg/);
  assert.equal(s.http, true);
});

test('pages are served with a strict CSP and no external origins', async () => {
  for (const p of ['/hub', '/phone', '/js/hub.js', '/js/phone.js', '/lib/selector.js', '/js/selector-worklet.js']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
    const body = await r.text();
    assert.ok(!/https?:\/\/(?!127\.0\.0\.1|localhost)/.test(body.replace(/\/\/ .*$/gm, '')), `${p} references no external URL`);
  }
  assert.equal((await fetch(`${base}/nope`)).status, 404);
  assert.equal((await fetch(`${base}/hub.html`)).status, 404, 'pages only via their routes');
  const csp = (await fetch(`${base}/phone`)).headers.get('content-security-policy');
  const wasm = await fetch(`${base}/vendor/rnnoise/rnnoise.wasm`);
  assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  assert.equal((await fetch(`${base}/vendor/rnnoise/worklet.js`)).status, 200);
  assert.match(csp, /connect-src 'self' wss:\/\/127\.0\.0\.1:\d+ ws:\/\/127\.0\.0\.1:\d+;/);
});

test('joining needs the session token', async () => {
  const { ws } = await open();
  const code = closeCode(ws);
  ws.send(JSON.stringify({ type: 'hello', role: 'phone', token: 'wrong', name: 'x' }));
  assert.equal(await code, 4001);
});

test('a phone that rejoins replaces its own stale connection', async () => {
  const { token } = await (await fetch(`${base}/api/session`)).json();
  const hub = await open();
  hub.ws.send(JSON.stringify({ type: 'hello', role: 'hub', token }));
  await waitFor(() => hub.msgs.find((m) => m.type === 'welcome'));
  const hello = (device) => JSON.stringify({ type: 'hello', role: 'phone', token, name: 'iPhone', device });

  const first = await open();
  first.ws.send(hello('device-aaaa'));
  const w1 = await waitFor(() => first.msgs.find((m) => m.type === 'welcome'));
  const other = await open();
  other.ws.send(hello('device-bbbb'));
  const w2 = await waitFor(() => other.msgs.find((m) => m.type === 'welcome'));

  const code = closeCode(first.ws);
  const again = await open();
  again.ws.send(hello('device-aaaa'));
  const w3 = await waitFor(() => again.msgs.find((m) => m.type === 'welcome'));
  assert.equal(await code, 4000);
  await waitFor(() => hub.msgs.find((m) => m.type === 'phone-joined' && m.id === w3.id && m.device === 'device-aaaa'));
  const order = hub.msgs.filter((m) => m.type === 'phone-left' || m.id === w3.id);
  assert.deepEqual(order.map((m) => [m.type, m.id]), [['phone-left', w1.id], ['phone-joined', w3.id]]);
  assert.notEqual(w2.id, w1.id, 'another phone with the same name is untouched');

  const odd = await open();
  odd.ws.send(hello('<bad id>'));
  const w4 = await waitFor(() => odd.msgs.find((m) => m.type === 'welcome'));
  const joined = await waitFor(() => hub.msgs.find((m) => m.type === 'phone-joined' && m.id === w4.id));
  assert.equal(joined.device, null, 'malformed ids are ignored');
  for (const c of [hub, other, again, odd]) c.ws.terminate();
});

test('signalling relays offer/answer/ice/state between a phone and the hub', async () => {
  const { token } = await (await fetch(`${base}/api/session`)).json();
  const hub = await open();
  hub.ws.send(JSON.stringify({ type: 'hello', role: 'hub', token }));
  await waitFor(() => hub.msgs.find((m) => m.type === 'welcome'));

  const phone = await open();
  phone.ws.send(JSON.stringify({ type: 'hello', role: 'phone', token, name: '<b>Desk 1</b>' }));
  const welcome = await waitFor(() => phone.msgs.find((m) => m.type === 'welcome'));
  assert.equal(welcome.hub, true);
  await waitFor(() => phone.msgs.find((m) => m.type === 'hub-ready'));
  const joined = await waitFor(() => hub.msgs.find((m) => m.type === 'phone-joined'));
  assert.equal(joined.name, 'bDesk 1/b', 'name is sanitised');

  phone.ws.send(JSON.stringify({ type: 'offer', sdp: 'v=0 offer' }));
  const offer = await waitFor(() => hub.msgs.find((m) => m.type === 'offer'));
  assert.equal(offer.from, welcome.id);

  hub.ws.send(JSON.stringify({ type: 'answer', to: welcome.id, sdp: 'v=0 answer' }));
  await waitFor(() => phone.msgs.find((m) => m.type === 'answer' && m.sdp === 'v=0 answer'));

  phone.ws.send(JSON.stringify({ type: 'ice', candidate: { candidate: 'c1' } }));
  await waitFor(() => hub.msgs.find((m) => m.type === 'ice' && m.candidate.candidate === 'c1'));

  phone.ws.send(JSON.stringify({ type: 'state', muted: true }));
  await waitFor(() => hub.msgs.find((m) => m.type === 'state' && m.muted === true));

  hub.ws.send(JSON.stringify({ type: 'active', to: welcome.id, on: true }));
  await waitFor(() => phone.msgs.find((m) => m.type === 'active' && m.on));

  // a phone dropping is reported to the hub
  phone.ws.terminate();
  await waitFor(() => hub.msgs.find((m) => m.type === 'phone-left' && m.id === welcome.id));

  // a second hub replaces the first
  const hub2 = await open();
  const code = closeCode(hub.ws);
  hub2.ws.send(JSON.stringify({ type: 'hello', role: 'hub', token }));
  assert.equal(await code, 4000);
  hub2.ws.close();
});

test('cross-site WebSocket origins are refused', async () => {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/ws`, { origin: 'https://evil.example' });
  assert.equal(await closeCode(ws), 4003);
});

test('helpers', () => {
  assert.ok(isLoopback('127.0.0.1') && isLoopback('::1') && isLoopback('::ffff:127.0.0.1'));
  assert.ok(!isLoopback('192.168.1.20') && !isLoopback(undefined));
  assert.ok(tokensEqual('abc', 'abc'));
  assert.ok(!tokensEqual('abc', 'abd') && !tokensEqual('abc', 'ab') && !tokensEqual(undefined, 'a'));
});

test('missing certificates give a clear error', () => {
  const cfg = loadConfig(['--cert', '/nonexistent/cert.pem', '--key', '/nonexistent/key.pem'], {});
  assert.throws(() => createRoomRelayServer(cfg), (err) => err instanceof CertError && /mkcert/.test(err.message) && /--http/.test(err.message));
});

test('HTTP mode always binds to loopback', () => {
  assert.equal(loadConfig(['--http', '--host', '0.0.0.0'], {}).host, '127.0.0.1');
  assert.throws(() => loadConfig(['--port', 'abc'], {}));
});

test('the log takes entries only from a joined phone, corrects its clock and hides the session code', async () => {
  const { token } = await (await fetch(`${base}/api/session`)).json();
  const post = (body) => fetch(`${base}/api/log`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const now = Date.now() - 3_600_000; // this phone's clock is an hour slow
  const entries = [{ at: now - 1000, ev: 'mic-open', d: { sampleRate: 48000 } }, { nonsense: true }, { ev: 'big', d: { x: 'y'.repeat(9000) } }];
  assert.equal((await post({ src: 'phone', t: 'wrong', now, entries })).status, 403);
  assert.equal((await post({ src: 'phone', t: token, name: 'iPhone 6s', now, entries })).status, 204);
  await fetch(`${base}/phone?t=${token}`);
  const text = await waitFor(() => {
    const s = fs.readFileSync(relay.log.file, 'utf8');
    return s.includes('"/phone"') && s;
  });
  assert.ok(!text.includes(token));
  const lines = text.trim().split('\n').map((l) => JSON.parse(l));
  const mic = lines.filter((l) => l.ev === 'mic-open');
  assert.equal(mic.length, 1);
  assert.equal(mic[0].name, 'iPhone 6s');
  assert.ok(Math.abs(Date.parse(mic[0].t) - (Date.now() - 1000)) < 5000, 'clock corrected');
  assert.deepEqual(lines.find((l) => l.ev === 'big').d, { tooLong: true });
});

test('test recordings are saved only when they come from the hub page itself', async () => {
  const send = (origin) => fetch(`${base}/api/recording`, { method: 'POST', body: 'zip', headers: origin ? { Origin: origin } : {} });
  assert.equal((await send(null)).status, 403);
  assert.equal((await send('https://evil.example')).status, 403);
  const res = await send(base);
  assert.equal(res.status, 200);
  assert.equal(fs.readFileSync((await res.json()).file, 'utf8'), 'zip');
});
