// SPDX-License-Identifier: MIT
// Small WebSocket signalling client with automatic reconnect.

export class SignalClient extends EventTarget {
  constructor({ role, token, name, device }) {
    super();
    this.role = role;
    this.token = token;
    this.name = name;
    this.device = device; // stable id, so the hub recognises a phone that rejoins
    this.ws = null;
    this.retryMs = 1000;
    this.closed = false;
    this.connected = false;
    this.fatal = null;
  }

  connect() {
    if (this.closed) return;
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'hello', role: this.role, token: this.token, name: this.name, device: this.device }));
    };
    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.type === 'welcome') {
        this.connected = true;
        this.retryMs = 1000;
      }
      this.dispatchEvent(new CustomEvent('message', { detail: msg }));
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      const was = this.connected;
      this.connected = false;
      // 4001 bad token, 4003 not allowed, 4004 kicked, 4000 replaced: do not retry
      if ([4000, 4001, 4003, 4004].includes(ev.code)) {
        this.fatal = ev.reason || `closed (${ev.code})`;
        this.dispatchEvent(new CustomEvent('fatal', { detail: { code: ev.code, reason: this.fatal } }));
        return;
      }
      this.dispatchEvent(new CustomEvent('down', { detail: { wasConnected: was } }));
      if (this.closed) return;
      this.timer = setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(10_000, this.retryMs * 2);
    };
    ws.onerror = () => {};
  }

  /** Try again at once instead of waiting for the next retry. */
  retryNow() {
    if (this.closed || this.connected || this.fatal) return;
    clearTimeout(this.timer);
    const old = this.ws;
    this.retryMs = 1000;
    this.connect(); // the old socket's close event is ignored from here on
    old?.close();
  }

  send(msg) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.connected) {
      this.ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  close() {
    this.closed = true;
    this.ws?.close();
  }
}

/** Prefer Opus on a transceiver when the browser supports codec preferences. */
export function preferOpus(transceiver) {
  try {
    const caps = RTCRtpReceiver.getCapabilities?.('audio');
    if (!caps || !transceiver.setCodecPreferences) return;
    const opus = caps.codecs.filter((c) => /opus/i.test(c.mimeType));
    const rest = caps.codecs.filter((c) => !/opus/i.test(c.mimeType));
    if (opus.length) transceiver.setCodecPreferences([...opus, ...rest]);
  } catch {
    // older browsers: SDP munging still applies
  }
}
