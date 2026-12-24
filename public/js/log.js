// SPDX-License-Identifier: MIT
// Diagnostic log for both pages: window.rrLog(event, data) sends what happened
// to the room-relay server on this network (never audio). Classic ES5 script,
// loaded first, so that it can report even when an old browser cannot run the
// page's modules.
(function () {
  var params = new URLSearchParams(location.search);
  var src = location.pathname === '/hub' ? 'hub' : 'phone';
  var token = params.get('t');
  var queue = [];
  var sending = false;
  var who = { name: undefined, device: undefined };

  function plain(d) {
    try {
      return JSON.parse(JSON.stringify(d || {}));
    } catch (e) {
      return { unreadable: true };
    }
  }

  function log(ev, d) {
    queue.push({ at: Date.now(), ev: ev, d: plain(d) });
    if (queue.length > 2000) queue.splice(0, queue.length - 2000); // keep the newest while offline
  }

  function body(entries) {
    return JSON.stringify({ src: src, t: token, name: who.name, device: who.device, now: Date.now(), entries: entries });
  }

  function flush() {
    if (sending || !queue.length || (src === 'phone' && !token)) return;
    var batch = queue.slice(0, 200);
    sending = true;
    var x = new XMLHttpRequest();
    x.open('POST', '/api/log');
    x.timeout = 5000;
    x.setRequestHeader('Content-Type', 'application/json');
    x.onloadend = function () {
      sending = false;
      // keep the batch if the server could not be reached; drop it if refused
      if (x.status) queue = queue.filter(function (e) { return batch.indexOf(e) < 0; });
    };
    x.send(body(batch));
  }

  function flushNow() {
    if (!queue.length || !navigator.sendBeacon) return;
    var batch = queue.slice(-200);
    if (navigator.sendBeacon('/api/log', new Blob([body(batch)], { type: 'application/json' }))) queue = [];
  }

  window.rrLog = log;
  window.rrLogWho = function (name, device) {
    who.name = name;
    who.device = device;
  };

  window.addEventListener('error', function (e) {
    var t = e.target;
    if (t && t !== window && (t.src || t.href)) log('load-failed', { url: String(t.src || t.href).split('?')[0] });
    else log('error', { message: e.message, file: String(e.filename || '').split('?')[0], line: e.lineno, col: e.colno, stack: e.error && String(e.error.stack).split('?t=')[0].slice(0, 1500) });
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    log('unhandled-rejection', { message: String((r && r.message) || r), name: r && r.name, stack: r && String(r.stack).slice(0, 1500) });
  });
  document.addEventListener('visibilitychange', function () {
    log('visibility', { state: document.visibilityState });
    if (document.visibilityState === 'hidden') flushNow();
  });
  window.addEventListener('pagehide', function () {
    log('pagehide');
    flushNow();
  });
  window.addEventListener('online', function () { log('online'); });
  window.addEventListener('offline', function () { log('offline'); });

  // a page that iOS suspends stops running timers: notice the gap afterwards
  var last = Date.now();
  setInterval(function () {
    var now = Date.now();
    if (now - last > 4000) log('page-was-frozen', { ms: now - last });
    last = now;
    flush();
  }, 1000);

  var md = navigator.mediaDevices;
  log('page-loaded', {
    ua: navigator.userAgent,
    lang: navigator.language,
    screen: screen.width + 'x' + screen.height + '@' + window.devicePixelRatio,
    secure: window.isSecureContext,
    has: {
      getUserMedia: !!(md && md.getUserMedia),
      webrtc: 'RTCPeerConnection' in window,
      audioContext: 'AudioContext' in window,
      audioWorklet: 'AudioWorkletNode' in window,
      wakeLock: 'wakeLock' in navigator,
      setCodecPreferences: 'RTCRtpTransceiver' in window && 'setCodecPreferences' in RTCRtpTransceiver.prototype,
      modules: 'noModule' in document.createElement('script'),
    },
  });
  flush();
})();
