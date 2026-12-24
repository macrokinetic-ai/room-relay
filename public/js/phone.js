// SPDX-License-Identifier: MIT
// Phone page: consent, capture, WebRTC to the hub, mute, meter, wake lock,
// loud warnings when capture stops, automatic reconnect.
import { mungeOpus } from '/lib/sdp.js';
import { SignalClient, preferOpus } from '/js/signal.js';

const log = (ev, d) => window.rrLog?.(ev, d);
const params = new URLSearchParams(location.search);
const token = params.get('t');
const rawAudio = params.get('proc') === 'off'; // disable browser audio processing (tests)
const testMode = params.get('test') === '1';
const $ = (id) => document.getElementById(id);

const WARNINGS = {
  'mic-ended': {
    title: 'Microphone stopped',
    text: 'The browser stopped the microphone. Tap below to restart it.',
    action: true,
  },
  'mic-interrupted': {
    title: 'Microphone interrupted',
    text: 'Another app or a call has taken the microphone. It will resume when the system releases it.',
  },
  'page-hidden': {
    title: 'Page in the background',
    text: 'Bring this page back to the front and keep the screen on, or the microphone stops.',
  },
  'conn-lost': {
    title: 'Connection lost',
    text: 'Lost the connection to the hub. Reconnecting automatically...',
  },
  'no-hub': {
    title: 'Hub not running',
    text: 'Waiting for the hub page to be opened on the computer...',
    quiet: true,
  },
};

const state = {
  stream: null,
  track: null,
  pc: null,
  signal: null,
  muted: false,
  ctx: null,
  analyser: null,
  wakeLock: null,
  warnings: new Set(),
  shownWarning: null,
  restartTimer: null,
  disconnectTimer: null,
  captureStartMs: null,
  speaker: false,
  active: false,
  stopped: false,
  speakerEl: null,
  processing: false, // browser echo cancellation / noise suppression in use
  processingTimer: null,
};

// ---------- consent ----------
const savedName = safeGet('room-relay-name');
$('name').value = params.get('name') || savedName || '';
if (!token) {
  $('no-token').hidden = false;
  $('start').disabled = true;
}

$('start').addEventListener('click', start);
$('rejoin').addEventListener('click', () => location.reload());
$('stop').addEventListener('click', () => stop('Stopped', 'The microphone is off. Nothing was recorded.'));
$('mute').addEventListener('click', () => setMuted(!state.muted));
$('warning-action').addEventListener('click', () => reacquire(true));

async function start() {
  $('start').disabled = true;
  $('consent-error').hidden = true;
  const name = ($('name').value || '').trim() || 'Phone';
  safeSet('room-relay-name', name);
  window.rrLogWho?.(name, deviceId());
  log('join-tapped', { name });
  try {
    // AudioContext and media element must be unlocked inside this tap.
    const AC = window.AudioContext || window.webkitAudioContext;
    state.ctx = new AC();
    state.ctx.onstatechange = () => log('audio-context', { state: state.ctx.state });
    await state.ctx.resume();
    log('audio-context', { state: state.ctx.state, sampleRate: state.ctx.sampleRate });
    state.speakerEl = new Audio();
    for (const ev of ['play', 'pause', 'stalled', 'error']) state.speakerEl.addEventListener(ev, () => log(`speaker-${ev}`, { muted: state.speakerEl.muted }));
    state.speakerEl.autoplay = true;
    state.speakerEl.playsInline = true;
    state.speakerEl.muted = true;
    state.speakerEl.srcObject = state.ctx.createMediaStreamDestination().stream;
    state.speakerEl.play().catch(() => {});

    await acquire();
  } catch (err) {
    log('start-failed', { name: err?.name, message: err?.message });
    $('start').disabled = false;
    const e = $('consent-error');
    e.textContent =
      err && err.name === 'NotAllowedError'
        ? 'Microphone permission was refused. Allow it in the browser settings for this site and try again.'
        : `Could not start the microphone: ${err && err.message ? err.message : err}`;
    e.hidden = false;
    return;
  }

  $('consent').hidden = true;
  $('live').hidden = false;
  $('phone-name').textContent = name;
  requestWakeLock();
  meterLoop();
  setInterval(logStats, 5000);

  state.signal = new SignalClient({ role: 'phone', token, name, device: deviceId() });
  state.signal.addEventListener('message', (ev) => onSignal(ev.detail));
  state.signal.addEventListener('down', () => {
    log('socket-down');
    setConn('Reconnecting', 'bad');
    closePeer();
    addWarning('conn-lost');
  });
  state.signal.addEventListener('fatal', (ev) => {
    log('socket-refused', ev.detail);
    closePeer();
    const why = ev.detail.code === 4001 ? 'The session code is no longer valid. Scan the QR code on the hub again.'
      : ev.detail.code === 4000 ? 'This phone joined again in another page or tab.'
      : ev.detail.code === 4004 ? 'The hub removed this phone.'
      : `The hub refused the connection (${ev.detail.reason}).`;
    stop('Disconnected', why);
  });
  state.signal.connect();
}

async function acquire() {
  // A phone that is only a microphone sends plain sound: the browser's voice
  // processing changes levels, and the hub must compare phones fairly (it
  // removes noise itself, once). The speaker phone needs it, because only the
  // phone can cancel the sound it plays.
  const processing = state.speaker && !rawAudio;
  const audio = { echoCancellation: processing, noiseSuppression: processing, autoGainControl: false, channelCount: 1 };
  const asked = Date.now();
  const stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
  const track = stream.getAudioTracks()[0];
  if (!track) throw new Error('no audio track');
  state.captureStartMs = Date.now();
  state.stream?.getTracks().forEach((t) => t.stop());
  state.stream = stream;
  state.track = track;
  state.processing = processing;
  log('mic-open', { ms: Date.now() - asked, label: track.label, asked: audio, got: track.getSettings?.() });
  clearWarning('mic-interrupted'); // some browsers mute the old track first
  track.enabled = !state.muted;
  for (const ev of ['ended', 'mute', 'unmute']) track.addEventListener(ev, () => log(`mic-${ev}`, { current: state.track === track }));
  track.addEventListener('ended', () => {
    if (state.track === track && !state.stopped) {
      addWarning('mic-ended');
      setTimeout(() => reacquire(false), 500);
    }
  });
  track.addEventListener('mute', () => state.track === track && addWarning('mic-interrupted'));
  track.addEventListener('unmute', () => state.track === track && clearWarning('mic-interrupted'));

  const src = state.ctx.createMediaStreamSource(stream);
  state.analyser = state.ctx.createAnalyser();
  state.analyser.fftSize = 1024;
  src.connect(state.analyser);

  const sender = state.pc?.getSenders()[0];
  if (sender) await sender.replaceTrack(track);
  sendState();
}

/** Switch voice processing once the speaker role has settled (it flips briefly on every reconnect). */
function updateProcessing() {
  clearTimeout(state.processingTimer);
  state.processingTimer = setTimeout(() => {
    if (state.stopped || !state.stream || rawAudio || state.processing === state.speaker) return;
    acquire().catch(() => addWarning('mic-ended'));
  }, 1500);
}

async function reacquire(fromUser) {
  if (state.stopped) return;
  if (state.track && state.track.readyState === 'live') return clearWarning('mic-ended');
  try {
    if (state.ctx.state !== 'running') await state.ctx.resume();
    await acquire();
    clearWarning('mic-ended');
  } catch {
    if (fromUser) $('warning-text').textContent = 'Could not restart the microphone. Reload the page.';
  }
}

// ---------- signalling + WebRTC ----------
function onSignal(msg) {
  switch (msg.type) {
    case 'welcome':
      setConn(msg.hub ? 'Connecting' : 'Waiting for hub', msg.hub ? 'warn' : 'bad');
      clearWarning('conn-lost');
      if (!msg.hub) addWarning('no-hub');
      sendState();
      break;
    case 'hub-ready':
      clearWarning('no-hub');
      startPeer();
      break;
    case 'hub-gone':
      closePeer();
      setConn('Waiting for hub', 'bad');
      addWarning('no-hub');
      break;
    case 'answer':
      state.pc?.setRemoteDescription({ type: 'answer', sdp: mungeOpus(msg.sdp) }).catch((err) => {
        log('answer-failed', { message: err?.message });
        schedulePeerRestart();
      });
      break;
    case 'ice':
      if (state.pc && msg.candidate) state.pc.addIceCandidate(msg.candidate).catch(() => {});
      break;
    case 'speaker':
      setSpeaker(msg.on);
      break;
    case 'recording':
      $('recording').hidden = !msg.on;
      break;
    case 'active':
      state.active = !!msg.on;
      $('live-badge').hidden = !state.active;
      document.body.classList.toggle('is-active', state.active);
      break;
    default:
      break;
  }
}

async function startPeer() {
  closePeer();
  const pc = new RTCPeerConnection({ iceServers: [] }); // LAN only, no external servers
  state.pc = pc;
  const tr = pc.addTransceiver(state.track, { direction: 'sendrecv', streams: [state.stream] });
  preferOpus(tr);
  pc.oniceconnectionstatechange = () => log('ice', { state: pc.iceConnectionState });
  pc.onicecandidate = (ev) => {
    if (ev.candidate) log('candidate', { type: ev.candidate.type, protocol: ev.candidate.protocol });
    if (ev.candidate) state.signal.send({ type: 'ice', candidate: ev.candidate.toJSON() });
  };
  pc.ontrack = (ev) => {
    const s = ev.streams[0] || new MediaStream([ev.track]);
    state.speakerEl.srcObject = s;
    state.speakerEl.play().catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    if (state.pc !== pc) return;
    const cs = pc.connectionState;
    log('connection', { state: cs });
    clearTimeout(state.disconnectTimer);
    if (cs === 'connected') {
      setConn('Connected', 'ok');
      clearWarning('conn-lost');
    } else if (cs === 'disconnected') {
      setConn('Unstable', 'warn');
      state.disconnectTimer = setTimeout(() => {
        if (state.pc === pc && pc.connectionState !== 'connected') {
          addWarning('conn-lost');
          schedulePeerRestart();
        }
      }, 3000);
    } else if (cs === 'failed') {
      addWarning('conn-lost');
      schedulePeerRestart();
    }
  };
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    state.signal.send({ type: 'offer', sdp: mungeOpus(pc.localDescription.sdp) });
  } catch (err) {
    log('offer-failed', { message: err?.message });
    schedulePeerRestart();
  }
}

function schedulePeerRestart() {
  clearTimeout(state.restartTimer);
  state.restartTimer = setTimeout(() => {
    if (!state.stopped && state.signal?.connected) startPeer();
  }, 1000);
}

function closePeer() {
  clearTimeout(state.restartTimer);
  clearTimeout(state.disconnectTimer);
  if (state.pc) {
    state.pc.onconnectionstatechange = null;
    state.pc.close();
    state.pc = null;
  }
  setSpeaker(false);
  state.active = false;
  $('live-badge').hidden = true;
  document.body.classList.remove('is-active');
}

function setSpeaker(on) {
  if (state.speaker !== !!on) log('speaker-role', { on: !!on });
  state.speaker = !!on;
  if (state.speakerEl) {
    state.speakerEl.muted = !state.speaker;
    if (state.speaker) state.speakerEl.play().catch(() => {});
  }
  updateProcessing();
  $('speaker-state').textContent = state.speaker ? 'On - playing the far end' : 'Off';
}

function sendState() {
  state.signal?.send({
    type: 'state',
    name: $('phone-name').textContent,
    muted: state.muted,
    warning: topWarning(),
    info: micInfo(),
  });
}

/** What the browser really gave us, for the test recording's notes. */
function micInfo() {
  const s = state.track?.getSettings?.() ?? {};
  const pick = Object.fromEntries(['sampleRate', 'channelCount', 'echoCancellation', 'noiseSuppression', 'autoGainControl'].map((k) => [k, s[k] ?? null]));
  const ios = /OS (\d+_\d+(?:_\d+)?) like Mac/.exec(navigator.userAgent)?.[1]?.replaceAll('_', '.') ?? null;
  return JSON.stringify({ ios, ...pick });
}

function setMuted(m) {
  log('mute', { on: m });
  state.muted = m;
  if (state.track) state.track.enabled = !m;
  const b = $('mute');
  b.classList.toggle('muted', m);
  b.setAttribute('aria-pressed', String(m));
  $('mute-label').textContent = m ? 'Muted - tap to unmute' : 'Mute';
  sendState();
}

function setConn(text, cls) {
  const el = $('conn');
  el.textContent = text;
  el.className = `pill ${cls || ''}`;
}

// ---------- warnings ----------
function addWarning(key) {
  if (state.stopped || state.warnings.has(key)) return;
  state.warnings.add(key);
  log('warning', { key });
  renderWarning();
  sendState();
}

function clearWarning(key) {
  if (!state.warnings.delete(key)) return;
  log('warning-cleared', { key });
  renderWarning();
  sendState();
}

function topWarning() {
  for (const k of Object.keys(WARNINGS)) if (state.warnings.has(k)) return k;
  return null;
}

function renderWarning() {
  const k = topWarning();
  const box = $('warning');
  if (!k) {
    box.hidden = true;
    state.shownWarning = null;
    return;
  }
  const w = WARNINGS[k];
  $('warning-title').textContent = w.title;
  $('warning-text').textContent = w.text;
  $('warning-action').hidden = !w.action;
  box.classList.toggle('quiet', !!w.quiet);
  box.hidden = false;
  if (state.shownWarning !== k && !w.quiet) alarm();
  state.shownWarning = k;
}

function alarm() {
  try {
    navigator.vibrate?.([300, 150, 300, 150, 300]);
  } catch {
    // vibration is optional
  }
  const ctx = state.ctx;
  if (!ctx || ctx.state !== 'running' || document.visibilityState !== 'visible') return;
  const t = ctx.currentTime;
  for (let i = 0; i < 3; i++) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = 1000;
    g.gain.setValueAtTime(0, t + i * 0.25);
    g.gain.linearRampToValueAtTime(0.5, t + i * 0.25 + 0.01);
    g.gain.setValueAtTime(0.5, t + i * 0.25 + 0.15);
    g.gain.linearRampToValueAtTime(0, t + i * 0.25 + 0.17);
    o.connect(g).connect(ctx.destination);
    o.start(t + i * 0.25);
    o.stop(t + i * 0.25 + 0.2);
  }
}

document.addEventListener('visibilitychange', () => {
  if (!state.stream || state.stopped) return;
  if (document.visibilityState === 'hidden') {
    addWarning('page-hidden');
  } else {
    clearWarning('page-hidden');
    state.ctx?.resume().catch(() => {});
    requestWakeLock();
    if (state.track?.readyState === 'ended') addWarning('mic-ended');
    if (state.warnings.size) alarm(); // remind loudly on return
  }
});

// ---------- wake lock ----------
async function requestWakeLock() {
  if (!('wakeLock' in navigator)) {
    // iPhones before iOS 16.4
    $('wake-state').textContent = 'Set Auto-Lock to Never in Settings';
    return;
  }
  if (document.visibilityState !== 'visible' || state.wakeLock) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    state.wakeLock = lock;
    log('wake-lock', { on: true });
    $('wake-state').textContent = 'Kept awake';
    lock.addEventListener('release', () => {
      state.wakeLock = null;
      log('wake-lock', { on: false });
      $('wake-state').textContent = 'May sleep - tap the page';
    });
  } catch (err) {
    log('wake-lock', { on: false, message: err?.message });
    $('wake-state').textContent = 'Keep the screen on manually';
  }
}
document.addEventListener('click', () => {
  if (state.stream && !state.wakeLock) requestWakeLock();
});

// ---------- meter ----------
function meterLoop() {
  const buf = new Float32Array(1024);
  const fill = $('meter-fill');
  const tick = () => {
    if (state.stopped) return;
    let db = -100;
    if (state.analyser && !state.muted) {
      state.analyser.getFloatTimeDomainData(buf);
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      db = 10 * Math.log10(s / buf.length + 1e-12);
      state.peakDb = Math.max(state.peakDb ?? -100, db);
      state.lowDb = Math.min(state.lowDb ?? 0, db);
    }
    const pct = Math.max(0, Math.min(100, ((db + 70) / 70) * 100));
    fill.style.width = `${pct}%`;
    fill.classList.toggle('hot', db > -10);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// ---------- log ----------
/** Every 5 s: is sound coming in, is it leaving, how good is the network. */
async function logStats() {
  if (state.stopped) return;
  const t = state.track;
  const d = {
    level: { loudest: round(state.peakDb), quietest: round(state.lowDb) },
    mic: t && { state: t.readyState, muted: t.muted, enabled: t.enabled },
    context: state.ctx?.state,
    connection: state.pc?.connectionState ?? 'none',
    active: state.active,
    speaker: state.speaker,
    wakeLock: !!state.wakeLock,
  };
  state.peakDb = state.lowDb = undefined;
  try {
    for (const r of (await state.pc?.getStats())?.values() ?? []) {
      if (r.type === 'outbound-rtp') d.sent = { packets: r.packetsSent, bytes: r.bytesSent };
      else if (r.type === 'remote-inbound-rtp') d.heardByHub = { lost: r.packetsLost, jitter: r.jitter, roundTrip: r.roundTripTime };
      else if (r.type === 'inbound-rtp') d.received = { packets: r.packetsReceived, lost: r.packetsLost, level: r.audioLevel };
      else if (r.type === 'candidate-pair' && r.nominated) d.path = { state: r.state, roundTrip: r.currentRoundTripTime };
    }
  } catch (err) {
    d.statsError = err?.message;
  }
  log('stats', d);
}

function round(v) {
  return v === undefined ? null : Math.round(v * 10) / 10;
}

// ---------- stop ----------
function stop(title, text) {
  state.stopped = true;
  log('stopped', { title, text });
  closePeer();
  state.signal?.close();
  state.stream?.getTracks().forEach((t) => t.stop());
  state.wakeLock?.release().catch(() => {});
  state.warnings.clear();
  $('warning').hidden = true;
  $('live').hidden = true;
  $('consent').hidden = true;
  $('ended').hidden = false;
  $('ended-title').textContent = title;
  $('ended-text').textContent = text;
}

/** Random id kept on this phone so the hub knows it again after a reload. */
function deviceId() {
  let id = safeGet('room-relay-device');
  if (!id) {
    // getRandomValues: randomUUID is missing on iOS before 15.4
    id = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, '0')).join('');
    safeSet('room-relay-device', id);
  }
  return id;
}

function safeGet(k) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function safeSet(k, v) {
  try {
    localStorage.setItem(k, v);
  } catch {
    // storage may be blocked; the name is only a convenience
  }
}

if (testMode) {
  window.__phone = {
    get captureStartMs() {
      return state.captureStartMs;
    },
    get connection() {
      return state.pc?.connectionState ?? 'none';
    },
    get active() {
      return state.active;
    },
    warnings: () => [...state.warnings],
    /** What the phone is really playing: element state + received audio level. */
    async playback() {
      const el = state.speakerEl;
      let level = 0;
      for (const r of (await state.pc?.getStats())?.values() ?? []) if (r.type === 'inbound-rtp' && r.kind === 'audio') level = r.audioLevel ?? 0;
      return { audible: !!el && !el.muted && !el.paused && level > 0.01, muted: el?.muted, paused: el?.paused, level };
    },
    /** Simulate a Wi-Fi drop: media only, or the signalling socket too. */
    get processing() {
      return state.processing;
    },
    get recordingShown() {
      return !$('recording').hidden;
    },
    dropPeer: () => schedulePeerRestart(),
    dropSocket: () => state.signal.ws.close(),
  };
}
