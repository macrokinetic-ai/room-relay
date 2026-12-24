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

// Problems, most serious first. `state` picks the icon and colour, `button`
// what the big button does (default: mute).
const WARNINGS = {
  'mic-ended': { state: 'stopped', word: 'Microphone stopped', text: 'This phone is no longer listening.', button: 'restart' },
  'mic-interrupted': { state: 'stopped', word: 'Microphone interrupted', text: 'Another app or a call is using it. It comes back when that ends.' },
  'page-hidden': { state: 'stopped', word: 'Page in the background', text: 'Keep this page in front, or the microphone stops.' },
  'conn-lost': { state: 'lost', word: 'Not connected', text: 'Trying again by itself...', button: 'retry' },
  'no-hub': { state: 'waiting', word: 'Waiting for the computer', text: 'Open Room Relay on the computer and press Start.', quiet: true },
};
const STATES = {
  connecting: { word: 'Connecting', text: "Connecting to the room's computer.", long: true },
  muted: { word: 'Muted', text: 'This microphone is off.' },
  paused: { word: 'Paused', text: 'People in the meeting are speaking.' },
  live: { word: 'Live', text: 'Sending sound to the meeting.' },
  ready: { word: 'Ready', text: 'Waiting for someone to speak.' },
};
const BUTTONS = { mute: 'Mute', unmute: 'Unmute', restart: 'Start microphone', retry: 'Try again' };
const RING = 553; // length of the ring's circle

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
  paused: false, // the computer holds every microphone while the far end talks
  connected: false,
  lostAt: null,
  button: 'mute',
  wakeNote: '',
  stopped: false,
  speakerEl: null,
  processing: false, // browser echo cancellation / noise suppression in use
  processingTimer: null,
};

// ---------- screen height ----------
// iOS 15 has no dvh, and its 100vh is taller than what Safari's bars leave free.
function fitHeight() {
  document.documentElement.style.setProperty('--visible-height', `${window.innerHeight}px`);
}
fitHeight();
window.addEventListener('resize', fitHeight);

// ---------- consent ----------
const savedName = safeGet('room-relay-name');
$('name').value = (params.get('name') || savedName || '').slice(0, 24);
$('lock-tip').hidden = 'wakeLock' in navigator; // iPhones before iOS 16.4 cannot be kept awake by a page
if (!token) {
  $('no-token').hidden = false;
  $('start').disabled = true;
}

$('start').addEventListener('click', start);
$('rejoin').addEventListener('click', () => location.reload());
$('stop').addEventListener('click', () => stop('Microphone off', 'This phone is not listening any more.'));
$('mute').addEventListener('click', onMainButton);

async function start() {
  const name = $('name').value.trim();
  if (!name) {
    showStartError('Enter a name for this microphone, for example Table 1.');
    $('name').focus();
    return;
  }
  $('start').disabled = true;
  $('consent-error').hidden = true;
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
    playSpeaker();

    await acquire();
  } catch (err) {
    log('start-failed', { name: err?.name, message: err?.message });
    $('start').disabled = false;
    $('start').textContent = 'Try again';
    showStartError(err?.name === 'NotAllowedError'
      ? 'Microphone access is blocked. Tap "aA" next to the address, choose Website Settings, allow Microphone, then try again.'
      : `Could not start the microphone: ${err?.message ?? err}`);
    return;
  }

  $('consent').hidden = true;
  $('live').hidden = false;
  $('phone-name').textContent = name;
  requestWakeLock();
  meterLoop();
  render();
  setInterval(render, 1000);
  setInterval(logStats, 5000);

  state.signal = new SignalClient({ role: 'phone', token, name, device: deviceId() });
  state.signal.addEventListener('message', (ev) => onSignal(ev.detail));
  state.signal.addEventListener('down', () => {
    log('socket-down');
    closePeer();
    addWarning('conn-lost');
  });
  state.signal.addEventListener('fatal', (ev) => {
    log('socket-refused', ev.detail);
    closePeer();
    const why = ev.detail.code === 4001 ? 'The code has changed. Scan the code on the computer again.'
      : ev.detail.code === 4000 ? 'This phone joined again in another tab.'
      : ev.detail.code === 4004 ? 'This phone was removed on the computer.'
      : `The computer refused the connection (${ev.detail.reason}).`;
    stop('Microphone off', why);
  });
  state.signal.connect();
}

function showStartError(text) {
  $('consent-error').textContent = text;
  $('consent-error').hidden = false;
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
    state.restartFailed = false;
    clearWarning('mic-ended');
  } catch {
    if (fromUser) state.restartFailed = true;
    render();
  }
}

// ---------- signalling + WebRTC ----------
function onSignal(msg) {
  switch (msg.type) {
    case 'welcome':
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
    case 'mute': // the computer mutes or unmutes this phone; say so on the screen
      state.hostNote = msg.on ? 'Muted from the computer.' : 'Unmuted from the computer.';
      setMuted(!!msg.on, 'computer');
      break;
    case 'recording':
      $('recording').hidden = !msg.on;
      break;
    case 'active':
      state.active = !!msg.on;
      render();
      break;
    case 'paused':
      state.paused = !!msg.on;
      render();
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
    playSpeaker();
  };
  pc.onconnectionstatechange = () => {
    if (state.pc !== pc) return;
    const cs = pc.connectionState;
    log('connection', { state: cs });
    clearTimeout(state.disconnectTimer);
    if (cs === 'connected') {
      state.connected = true;
      clearWarning('conn-lost');
      render();
    } else if (cs === 'disconnected') {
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
  state.paused = false;
  state.connected = false;
  render();
}

/** Start (or restart) the loudspeaker. iOS may refuse without a tap: then ask for one. */
function playSpeaker() {
  const el = state.speakerEl;
  if (!el) return;
  el.play().then(() => {
    if (state.needTap) log('speaker-unlocked');
    state.needTap = false;
    render();
  }).catch((err) => {
    log('speaker-play-refused', { name: err?.name, message: err?.message, muted: el.muted });
    if (state.speaker && err?.name === 'NotAllowedError') state.needTap = true;
    render();
  });
}
document.addEventListener('click', () => state.needTap && playSpeaker());

function setSpeaker(on) {
  if (state.speaker !== !!on) log('speaker-role', { on: !!on });
  state.speaker = !!on;
  if (state.speakerEl) {
    state.speakerEl.muted = !state.speaker;
    if (state.speaker) playSpeaker();
  }
  updateProcessing();
  render();
}

function sendState() {
  state.signal?.send({
    type: 'state',
    name: $('phone-name').textContent,
    muted: state.muted,
    warning: state.stopped ? 'stopped' : topWarning(), // 'stopped': left on purpose, not lost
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

function setMuted(m, by = 'phone') {
  log('mute', { on: m, by });
  state.muted = m;
  if (state.track) state.track.enabled = !m;
  render();
  sendState();
}

function onMainButton() {
  if (state.button === 'restart') reacquire(true);
  else if (state.button === 'retry') {
    log('try-again-tapped');
    if (state.signal.connected) startPeer();
    else state.signal.retryNow();
  } else {
    state.hostNote = null;
    setMuted(!state.muted);
  }
}

// ---------- the one screen ----------
function render() {
  if (state.stopped) return;
  const key = topWarning();
  const w = WARNINGS[key];
  const name = !state.connected ? 'connecting' : state.muted ? 'muted' : state.paused ? 'paused' : state.active ? 'live' : 'ready';
  const v = w ?? STATES[name];
  const look = w ? w.state : name;
  const live = $('live');
  if (live.dataset.state !== look) log('screen', { state: look, warning: key });
  live.dataset.state = look;
  live.classList.toggle('long', !!w || !!v.long);
  setText('word', v.word);

  let text = v.text;
  state.lostAt = key === 'conn-lost' ? state.lostAt ?? Date.now() : null;
  if (state.lostAt && Date.now() - state.lostAt > 30_000) text += ' Check that this phone and the computer are on the same Wi-Fi.';
  if (key === 'mic-ended' && state.restartFailed) text = 'It could not start again. Close this page and scan the code again.';
  setText('state-text', text);

  const notes = [];
  if ((w || name === 'connecting') && state.muted) notes.push('This microphone stays muted.');
  if (state.hostNote) notes.push(state.hostNote);
  if (state.speaker) notes.push(state.needTap ? 'Tap the screen once to turn the sound on.' : 'This phone also plays the meeting.');
  if (state.wakeNote && !w) notes.push(state.wakeNote);
  setText('notes', notes.join(' '));

  state.button = w?.button ?? (state.muted ? 'unmute' : 'mute');
  setText('mute', BUTTONS[state.button]);
  state.meterOn = !w && (name === 'live' || name === 'ready');
}

function setText(id, text) {
  if ($(id).textContent !== text) $(id).textContent = text;
}

// ---------- warnings ----------
function addWarning(key) {
  if (state.stopped || state.warnings.has(key)) return;
  state.warnings.add(key);
  log('warning', { key });
  warningChanged();
  sendState();
}

function clearWarning(key) {
  if (!state.warnings.delete(key)) return;
  log('warning-cleared', { key });
  warningChanged();
  sendState();
}

function topWarning() {
  for (const k of Object.keys(WARNINGS)) if (state.warnings.has(k)) return k;
  return null;
}

function warningChanged() {
  const k = topWarning();
  render();
  if (k && state.shownWarning !== k && !WARNINGS[k].quiet) alarm();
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
function setWakeNote(text) {
  state.wakeNote = text;
  render();
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator)) {
    // iPhones before iOS 16.4
    setWakeNote('Set Auto-Lock to Never, or the screen locks.');
    return;
  }
  if (document.visibilityState !== 'visible' || state.wakeLock) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    state.wakeLock = lock;
    log('wake-lock', { on: true });
    setWakeNote('');
    lock.addEventListener('release', () => {
      state.wakeLock = null;
      log('wake-lock', { on: false });
      setWakeNote('Tap the screen to keep it awake.');
    });
  } catch (err) {
    log('wake-lock', { on: false, message: err?.message });
    setWakeNote('Keep the screen on yourself.');
  }
}
document.addEventListener('click', () => {
  if (state.stream && !state.wakeLock) requestWakeLock();
});

// ---------- meter ----------
function meterLoop() {
  const buf = new Float32Array(1024);
  const ring = $('ring-level');
  let shown = 0;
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
    const level = state.meterOn ? Math.max(0, Math.min(1, (db + 60) / 60)) : 0;
    shown = level > shown ? level : shown + (level - shown) * 0.08; // quick up, slow down
    if (shown < 0.005) shown = 0;
    ring.style.strokeDashoffset = RING * (1 - shown);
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
    speakerEl: state.speakerEl && { muted: state.speakerEl.muted, paused: state.speakerEl.paused, volume: state.speakerEl.volume, time: round(state.speakerEl.currentTime) },
    wakeLock: !!state.wakeLock,
  };
  state.peakDb = state.lowDb = undefined;
  try {
    for (const r of (await state.pc?.getStats())?.values() ?? []) {
      if (r.type === 'outbound-rtp') d.sent = { packets: r.packetsSent, bytes: r.bytesSent };
      else if (r.type === 'remote-inbound-rtp') d.heardByHub = { lost: r.packetsLost, jitter: r.jitter, roundTrip: r.roundTripTime };
      else if (r.type === 'inbound-rtp') d.received = { packets: r.packetsReceived, lost: r.packetsLost, level: r.audioLevel, bufferDelay: r.jitterBufferDelay, bufferCount: r.jitterBufferEmittedCount, playout: r.estimatedPlayoutTimestamp };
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
  sendState();
  log('stopped', { title, text });
  closePeer();
  state.signal?.close();
  state.stream?.getTracks().forEach((t) => t.stop());
  state.wakeLock?.release().catch(() => {});
  state.warnings.clear();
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
