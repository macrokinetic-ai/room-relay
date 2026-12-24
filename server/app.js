// SPDX-License-Identifier: MIT
// HTTP(S) server: serves the pages, the session (token + QR join link) and
// WebRTC signalling over WebSocket. No media passes through the server.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import qrcode from 'qrcode-generator';
import { ROOT, lanAddress } from './config.js';
import { createLog, readBatch } from './log.js';

const MAX_MESSAGE_BYTES = 64 * 1024;
const PING_INTERVAL_MS = 10_000;

export class CertError extends Error {}

export function isLoopback(address) {
  if (!address) return false;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export function newToken() {
  return crypto.randomBytes(18).toString('base64url');
}

export function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function loadTls(config) {
  const missing = [config.certFile, config.keyFile].filter((f) => !fs.existsSync(f));
  if (missing.length) {
    throw new CertError(
      [
        `TLS certificate not found: ${missing.join(', ')}`,
        '',
        'Phones only allow microphone access over HTTPS. Create a local certificate with mkcert:',
        '  npm run certs            (runs mkcert for localhost and this machine\'s LAN address)',
        'or set CERT_FILE / KEY_FILE to existing files. See docs/macos-setup.md.',
        '',
        'For automated tests on this machine only, start with plain HTTP on 127.0.0.1:',
        '  npm start -- --http',
      ].join('\n'),
    );
  }
  return { cert: fs.readFileSync(config.certFile), key: fs.readFileSync(config.keyFile) };
}

function securityHeaders(req, res, next) {
  // 'self' covers same-origin WebSockets in current browsers; the explicit
  // ws(s):// entry helps older mobile browsers that do not apply it to ws.
  const host = /^[A-Za-z0-9.\-]+(:\d+)?$|^\[[0-9A-Fa-f:.]+\](:\d+)?$/.test(req.headers.host ?? '') ? req.headers.host : null;
  const ws = host ? ` wss://${host} ws://${host}` : '';
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' data:; " +
      `connect-src 'self'${ws}; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`,
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'microphone=(self), display-capture=(self), camera=(), geolocation=()');
  res.setHeader('Cache-Control', 'no-store');
  next();
}

function sanitizeName(name) {
  if (typeof name !== 'string') return 'Phone';
  const clean = name.replace(/[\u0000-\u001f<>&"'`]/g, '').trim().slice(0, 40);
  return clean || 'Phone';
}

/** A phone's own random id: only used to recognise it when it rejoins. */
export function sanitizeDevice(device) {
  return typeof device === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(device) ? device : null;
}

/**
 * Create the room-relay server. Returns { server, session, listen(), close() }.
 */
export function createRoomRelayServer(config) {
  const tls = config.http ? null : loadTls(config);
  const session = { token: newToken(), startedAt: Date.now() };
  const log = createLog(config.logDir);
  const app = express();
  app.disable('x-powered-by');
  app.use(securityHeaders);
  app.use((req, res, next) => {
    // paths only: the query holds the session token
    res.on('finish', () => {
      if (req.path === '/api/log') return;
      log.write('server', 'http', { from: req.socket.remoteAddress, method: req.method, path: req.path, status: res.statusCode, ua: req.path === '/phone' ? req.headers['user-agent'] : undefined });
    });
    next();
  });

  const pub = path.join(ROOT, 'public');
  const localOnly = (req, res, next) => {
    if (isLoopback(req.socket.remoteAddress)) return next();
    res.status(403).type('text').send('The hub page is only available on the machine running the server.');
  };

  const sameOrigin = (req, res, next) => {
    let ok = false;
    try {
      ok = new URL(req.headers.origin).host === req.headers.host;
    } catch {
      // no or bad Origin
    }
    if (ok) return next();
    res.status(403).end();
  };

  app.get('/', (req, res) => res.redirect(isLoopback(req.socket.remoteAddress) ? '/hub' : '/phone'));
  app.get('/hub', localOnly, (_req, res) => res.sendFile(path.join(pub, 'hub.html')));
  app.get('/phone', (_req, res) => res.sendFile(path.join(pub, 'phone.html')));
  app.post('/api/log', express.json({ limit: '512kb' }), (req, res) => {
    const src = req.body?.src === 'hub' ? 'hub' : 'phone';
    const allowed = src === 'hub' ? isLoopback(req.socket.remoteAddress) : tokensEqual(req.body?.t, session.token);
    if (!allowed) return res.status(403).end();
    for (const e of readBatch(req.body)) log.write(src, e.ev, e.data, e.at);
    res.status(204).end();
  });
  // A test recording made on the hub page, saved next to the program.
  app.post('/api/recording', localOnly, sameOrigin, (req, res) => {
    const name = `room-relay-test-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.zip`;
    fs.mkdirSync(config.recordingsDir, { recursive: true });
    const file = path.join(config.recordingsDir, name);
    const failed = (err) => {
      log.write('server', 'recording-failed', { message: err.message });
      fs.rm(file, { force: true }, () => {});
      if (!res.headersSent) res.status(500).end();
    };
    const out = fs.createWriteStream(file, { flags: 'wx' });
    req.on('aborted', () => out.destroy(new Error('upload stopped')));
    out.on('error', failed);
    out.on('finish', () => {
      log.write('server', 'recording-saved', { file: name, bytes: out.bytesWritten });
      res.json({ file });
    });
    req.pipe(out);
  });
  app.get('/healthz', (_req, res) => res.type('text').send('ok'));
  app.get('/api/session', localOnly, (req, res) => {
    const joinUrl = joinLink(req);
    const qr = qrcode(0, 'M');
    qr.addData(joinUrl);
    qr.make();
    res.json({
      token: session.token,
      joinUrl,
      qrSvg: qr.createSvgTag({ cellSize: 6, margin: 4, scalable: true }),
      http: !!config.http,
      phones: signalling.phoneList(),
    });
  });
  // pages are only served through the routes above (the hub is local-only)
  app.use((req, res, next) => (req.path.endsWith('.html') ? res.status(404).type('text').send('Not found') : next()));
  // noise suppression engine (RNNoise as WebAssembly), served locally
  const rnnoise = path.join(ROOT, 'node_modules', '@sapphi-red', 'web-noise-suppressor', 'dist');
  app.get('/vendor/rnnoise/worklet.js', (_req, res) => res.sendFile(path.join(rnnoise, 'rnnoise', 'workletProcessor.js')));
  app.get('/vendor/rnnoise/rnnoise.wasm', (_req, res) => res.sendFile(path.join(rnnoise, 'rnnoise.wasm')));
  app.use('/lib', express.static(path.join(ROOT, 'lib'), { index: false }));
  app.use(express.static(pub, { index: false, extensions: [] }));
  app.use((_req, res) => res.status(404).type('text').send('Not found'));

  const server = tls ? https.createServer(tls, app) : http.createServer(app);

  // A phone that does not trust the certificate never gets as far as a page:
  // this is the only trace it leaves.
  server.on('tlsClientError', (err, socket) => log.write('server', 'tls-refused', { from: socket.remoteAddress, code: err.code, message: err.message }));

  function joinLink(req) {
    const scheme = config.http ? 'http' : 'https';
    const port = server.address()?.port ?? config.port;
    let host = config.publicHost;
    if (!host) host = config.http ? '127.0.0.1' : (lanAddress() ?? req.hostname ?? 'localhost');
    const hostPart = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    return `${scheme}://${hostPart}:${port}/phone?t=${encodeURIComponent(session.token)}`;
  }

  const signalling = createSignalling(server, session, config, log);

  return {
    server,
    session,
    log,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.off('error', reject);
          log.write('server', 'started', { node: process.version, platform: `${process.platform} ${process.arch}`, port: server.address().port, http: !!config.http, lan: lanAddress() });
          resolve(server.address());
        });
      });
    },
    close() {
      signalling.close();
      log.write('server', 'stopped');
      log.close();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function createSignalling(server, session, config, log) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MESSAGE_BYTES });
  let hub = null; // ws
  const phones = new Map(); // id -> { ws, name, muted, warning }

  const send = (ws, msg) => {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg));
  };

  const phoneList = () =>
    [...phones.entries()].map(([id, p]) => ({ id, name: p.name, device: p.device, muted: p.muted, warning: p.warning }));

  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        log.write('server', 'socket-dead', { note: 'no answer to ping for 10 s' });
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, PING_INTERVAL_MS);
  pinger.unref();

  wss.on('connection', (ws, req) => {
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    const origin = req.headers.origin;
    if (origin) {
      // reject cross-site WebSocket connections
      let ok = false;
      try {
        ok = new URL(origin).host === req.headers.host;
      } catch {
        ok = false;
      }
      if (!ok) return ws.close(4003, 'origin not allowed');
    }
    const local = isLoopback(req.socket.remoteAddress);
    let role = null;
    let id = null;

    const helloTimer = setTimeout(() => ws.close(4001, 'hello timeout'), 5000);

    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return ws.close(4002, 'bad json');
      }
      if (!msg || typeof msg.type !== 'string') return;

      if (role === null) {
        if (msg.type !== 'hello') return ws.close(4002, 'hello first');
        clearTimeout(helloTimer);
        if (!tokensEqual(msg.token, session.token)) return ws.close(4001, 'bad token');
        if (msg.role === 'hub') {
          if (!local) return ws.close(4003, 'hub must run on the server machine');
          if (hub) {
            send(hub, { type: 'replaced' });
            hub.close(4000, 'replaced by a new hub');
          }
          hub = ws;
          role = 'hub';
          log.write('server', 'hub-joined');
          send(ws, { type: 'welcome', role, phones: phoneList() });
          for (const p of phones.values()) send(p.ws, { type: 'hub-ready' });
          return;
        }
        if (msg.role === 'phone') {
          const device = sanitizeDevice(msg.device);
          // The same phone is back while its old socket still looks open
          // (Wi-Fi drops are only noticed at the next ping): retire the old one.
          for (const [oldId, old] of phones) {
            if (!device || old.device !== device) continue;
            phones.delete(oldId);
            send(hub, { type: 'phone-left', id: oldId });
            old.ws.close(4000, 'this phone joined again');
          }
          if (phones.size >= config.maxPhones) return ws.close(4009, 'too many phones');
          role = 'phone';
          id = crypto.randomBytes(6).toString('hex');
          const p = { ws, name: sanitizeName(msg.name), device, muted: false, warning: null };
          phones.set(id, p);
          log.write('server', 'phone-joined', { id, name: p.name, device: p.device, from: req.socket.remoteAddress });
          send(ws, { type: 'welcome', role, id, hub: !!hub });
          send(hub, { type: 'phone-joined', id, name: p.name, device: p.device });
          if (hub) send(ws, { type: 'hub-ready' });
          return;
        }
        return ws.close(4002, 'unknown role');
      }

      if (role === 'phone') {
        const p = phones.get(id);
        if (!p) return;
        switch (msg.type) {
          case 'offer':
            if (typeof msg.sdp === 'string' && msg.sdp.length < 20000) send(hub, { type: 'offer', from: id, sdp: msg.sdp });
            break;
          case 'ice':
            if (msg.candidate && typeof msg.candidate === 'object') send(hub, { type: 'ice', from: id, candidate: msg.candidate });
            break;
          case 'state':
            if (msg.name !== undefined) p.name = sanitizeName(msg.name);
            p.muted = !!msg.muted;
            p.warning = typeof msg.warning === 'string' ? msg.warning.slice(0, 40) : null;
            p.info = typeof msg.info === 'string' ? msg.info.slice(0, 400) : null;
            send(hub, { type: 'state', from: id, name: p.name, muted: p.muted, warning: p.warning, info: p.info });
            break;
          default:
            break;
        }
        return;
      }

      if (role === 'hub') {
        const target = phones.get(msg.to);
        if (!target) return;
        switch (msg.type) {
          case 'answer':
            if (typeof msg.sdp === 'string' && msg.sdp.length < 20000) send(target.ws, { type: 'answer', sdp: msg.sdp });
            break;
          case 'ice':
            if (msg.candidate && typeof msg.candidate === 'object') send(target.ws, { type: 'ice', candidate: msg.candidate });
            break;
          case 'speaker':
          case 'recording':
          case 'active':
          case 'paused':
          case 'mute':
            send(target.ws, { type: msg.type, on: !!msg.on });
            break;
          case 'kick':
            send(target.ws, { type: 'kicked' });
            target.ws.close(4004, 'removed by hub');
            break;
          default:
            break;
        }
      }
    });

    ws.on('close', (code, reason) => {
      log.write('server', 'socket-closed', { role, id, name: phones.get(id)?.name, from: req.socket.remoteAddress, code, reason: reason.toString() });
      clearTimeout(helloTimer);
      if (role === 'hub' && hub === ws) {
        hub = null;
        for (const p of phones.values()) send(p.ws, { type: 'hub-gone' });
      } else if (role === 'phone' && id && phones.get(id)?.ws === ws) {
        phones.delete(id);
        send(hub, { type: 'phone-left', id });
      }
    });
    ws.on('error', () => {});
  });

  return {
    phoneList,
    close() {
      clearInterval(pinger);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
    },
  };
}
