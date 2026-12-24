# Architecture

room-relay has three parts:

| Part | Runs on | Job |
| --- | --- | --- |
| `server/` | the laptop (Node.js 24) | serves the pages, holds the session token, relays WebRTC signalling over a WebSocket, renders the QR join link. **No audio passes through it.** |
| `public/phone.html` | each phone's browser | consent, microphone capture, WebRTC sender, mute, level meter, wake lock, warnings, auto-reconnect, optional speaker |
| `public/hub.html` | desktop Chrome on the laptop | WebRTC receiver for every phone, the selector (an AudioWorklet), the output device, half-duplex gating, the dashboard |

The selector itself is `lib/selector.js`: plain JavaScript with no DOM or Node
APIs, imported by the AudioWorklet in the browser and by the unit tests in Node.

## Signalling flow

```
 phone                         server                          hub (laptop)
   |  GET /phone?t=TOKEN          |                                |
   |----------------------------->|                                |
   |  WS hello {role:phone,token} |   WS hello {role:hub,token}    |
   |----------------------------->|<-------------------------------|  (hub only from 127.0.0.1 / ::1)
   |  welcome {id}                |  welcome {phones:[...]}        |
   |<-----------------------------|------------------------------->|
   |  hub-ready                   |  phone-joined {id,name}        |
   |<-----------------------------|------------------------------->|
   |  offer {sdp}  ------------------------- offer {from,sdp} ---->|
   |<---- answer {sdp} --------------------- answer {to,sdp} ------|
   |  ice <------------------------------------------------> ice   |
   |  state {name,muted,warning} ---------- state {from,...} ----->|
   |<---- active {on} / speaker {on} ------------------------------|
   |  (socket closes)             |  phone-left {id}               |
   |                              |------------------------------->|
```

* The token is 18 random bytes (`crypto.randomBytes`), new on every server
  start, and is compared in constant time. Joining without it is refused
  (close code 4001). It is only handed out by `/api/session`, which, like the
  hub page, only answers requests from the machine itself.
* Cross-site WebSocket connections are refused (the `Origin` must match the
  `Host`).
* A second hub page replaces the first (close code 4000). When the hub goes
  away the phones are told (`hub-gone`) and re-offer as soon as it is back.
* The server pings every socket every 10 s and drops dead ones.
* `RTCPeerConnection` is created with `iceServers: []`: host candidates only,
  no STUN or TURN, nothing leaves the local network.

## Media path

```
phone mic ──getUserMedia──> Opus (mono, 32 kbps, FEC) ──WebRTC/LAN──> hub
                                                                      │
   MediaStreamSource per phone ──> AudioWorkletNode "room-relay-selector"
          (input 1..16)                 │  input 0: far-end reference
                                        ▼
                         one mono output = ONE phone at a time
                                        │
                     AudioContext.setSinkId(chosen device, e.g. a
                     virtual audio device the meeting app uses as its mic)
```

* **Phone capture.** `getUserMedia({audio:{channelCount:1, echoCancellation:false,
  noiseSuppression:false, autoGainControl:false}})`. Only the phone that is the
  speaker turns echo cancellation and noise suppression on, because only that
  phone can cancel its own sound. Automatic gain control is
  off so that levels from different phones stay comparable; the selector
  compares levels. (`?proc=off` turns all browser processing off; the
  simulator uses it.)
* **Codec.** Both sides prefer Opus (`setCodecPreferences` where supported)
  and both munge the remote SDP (`lib/sdp.js`): `stereo=0; sprop-stereo=0;
  useinbandfec=1; usedtx=0; maxaveragebitrate=32000; minptime=10`. DTX is off
  so a quiet phone keeps sending a continuous signal for level tracking.
* **Hub input.** Every remote stream is also attached to a muted `<audio>`
  element: Chrome only feeds remote WebRTC audio into Web Audio while a media
  element consumes it. Each phone gets one of 16 worklet input slots.
* **Noise suppression.** The selected mic passes through RNNoise (WebAssembly in
  its own AudioWorklet, 48 kHz, about 13 ms extra delay). It runs once, after the
  selection, so the selector always compares unprocessed levels. If it cannot
  load, the sound goes straight through.
* **Output.** The result (mono) goes to `AudioContext.destination`,
  whose device is chosen with `AudioContext.setSinkId()`.
* **Who plays the far end.** Exactly one: either the laptop (the meeting app plays
  the far end itself) or one chosen phone. For a phone, the hub puts the
  far-end track on that phone's existing transceiver with
  `RTCRtpSender.replaceTrack()` (no renegotiation) and every other phone gets
  `null`. The phone plays it through an element unlocked by the consent tap.

## Selector algorithm

All parameters are in `DEFAULTS` in `lib/selector.js`.

| Parameter | Value | Meaning |
| --- | --- | --- |
| `blockMs` | 20 ms | analysis block (960 samples at 48 kHz) |
| `smoothingMs` | 60 ms | time constant of the level used for comparisons |
| `vadMarginDb` | 9 dB | speech = smoothed level at least this far above the noise floor |
| `vadMinDb` | -70 dBFS | ...and above this absolute level |
| `vadHangoverMs` | 200 ms | speech flag held through short gaps between syllables |
| `floorRiseDbPerSec` | 3 dB/s | the noise floor creeps up slowly, so speech is not learned as noise |
| `floorFallMs` | 80 ms | ...and follows quieter blocks down quickly |
| `digitalSilenceDb` | -100 dBFS | blocks below this are "no signal" (stream not flowing yet, muted track, dead mic) and never move a mic's floor |
| `warmupMs` | 1000 ms | after a mic's signal starts, its floor follows the level both ways and it cannot be speech yet (codec and jitter buffer settling) |
| `dropoutDb` / `dropoutMaxMs` | 12 dB / 1000 ms | a sudden drop more than 12 dB below the floor is treated as a stream hiccup (concealment fading out), not as the room getting quieter: for up to 1 s it does not move the floor, then the mic re-warms for 300 ms. A real drop that lasts longer than 1 s is followed. |
| `switchMarginDb` | 4 dB | a candidate must score at least this much better than the active mic |
| `rankBy` | `snr` | score = smoothed level above the mic's own noise floor (as it was before the current speech); `level` compares plain loudness |
| `speechBand` | on | levels are measured between 250 Hz and 4 kHz; the audio itself is not filtered |
| `switchMs` | 150 ms | ...for 150 ms in a row (the 8th consecutive 20 ms block) |
| `holdMs` | 400 ms | no further switch for 400 ms after a switch |
| `rampMs` | 10 ms | equal-power crossfade on a switch; also the gate ramp |
| `fallbackRecentMs` | 2000 ms | see "Failure handling" |

Per block, for every mic:

1. `level` = mean-square energy of the block in dBFS.
2. `smoothed` follows `level` with a 60 ms one-pole filter.
3. `floor` falls toward `level` with an 80 ms time constant when the block is
   quieter, and rises by at most 3 dB/s when it is louder. So steady noise (a
   fan, a projector) becomes the floor within seconds, but speech, which keeps
   dipping between words, does not drag the floor up.
4. `speech` = `smoothed > floor + 9 dB` and `smoothed > -70 dBFS`, held for
   200 ms.

Then the decision:

* Candidates are mics that are not muted and have `speech`.
* With no active mic yet, the best-scoring candidate is selected at once.
* Otherwise every other mic collects *evidence*: +20 ms for each block in
  which it is over its speech threshold and its score is at least
  4 dB above the active mic's, -10 ms (half rate) for each block in which it
  is not, reset when it stops speaking. A mic with 150 ms of evidence takes
  over once 400 ms have passed since the last switch. A sustained advantage
  therefore switches after exactly 150 ms (the 8th block), a 3 dB advantage
  never switches and a 140 ms burst never switches, while phones whose streams
  arrive ~100 ms apart (different network jitter buffers) still switch
  correctly although their syllables do not line up block by block.
* If nobody speaks, nothing changes: the last talker's mic stays selected (no
  hunting between quiet mics).
* Muting the active phone switches away immediately; muted phones are never
  candidates.

Output, per sample:

* **Steady state:** `out[n] = x_active[n]`, exactly, unscaled. The other mics
  are not added, not even multiplied by zero. With no active mic the output
  is digital silence.
* **Switch:** a 10 ms equal-power crossfade (`gOut = cos(pi/2 * p)`,
  `gIn = sin(pi/2 * p)`, `p` from 1/480 to 1 at 48 kHz). This is the only time
  two mics are summed; the engine counts those samples (`overlapSamples`) and
  the tests check that it never exceeds one ramp per switch.

## Half-duplex gating

Phones near the loudspeaker hear the far end. Without echo cancellation the
remote side would hear itself. v0.1.0 does what a simple speakerphone does:
when the far end is talking, the room mics are muted ("gated").

* The far-end reference is worklet input 0, fed from the source chosen on the
  hub: an input device (for example the virtual device the meeting app plays
  into) or a browser tab's audio (`getDisplayMedia`).
* It has its own level tracker: `speech` = 9 dB above its floor and above
  -60 dBFS, with a 300 ms hangover so the room's echo tail is gated too.
  Because the far-end reference is a clean digital signal, exact zeros between
  words count as real silence there.
* While gated the output ramps to zero over 10 ms and the selector is frozen
  (levels are still tracked, but no switch happens), so the echo does not
  move the selection to the mic nearest the loudspeaker.
* Modes: **Pause the room microphones** (default) with a manual override **Automatic / Keep on /
  Keep paused**, and **Never pause** (never gate) for the clean baseline when
  nobody in the room plays the far end out loud.

Limits: the room cannot interrupt the far end (double-talk is lost on the
room side), and gating is only as good as the far-end reference; if the
meeting audio does not reach the hub, nothing is gated.

## Failure handling

| What fails | What happens |
| --- | --- |
| A phone drops (Wi-Fi loss, page closed, battery, crash) | Its WebSocket closes, the server sends `phone-left`, the hub removes the mic from the worklet and disconnects its input. If it was active, the selector moves on at once (no hold): the loudest mic speaking now, else the loudest that heard speech in the last 2 s, else the mic with the lowest noise floor that has ever had signal. The new mic fades in over 10 ms. The AudioContext and the output graph are never stopped or rebuilt. |
| WebRTC fails but the socket stays up | The hub releases that phone's input; the phone re-offers after 1 s. |
| A remote stream stalls | Its level falls to digital silence; it stops being a candidate and the next talker wins normally. |
| The hub page reloads | Phones get `hub-gone`, show "Hub not running", and re-offer on `hub-ready`. |
| Capture stops on a phone (track `ended`/`mute`, page hidden, connection lost) | A full-screen message in red, vibration and a short beep; the state is also shown on the hub dashboard. The phone retries the microphone automatically and offers a restart button; the socket reconnects with back-off (1 s to 10 s). |
| The screen would sleep | Screen Wake Lock where supported, re-acquired on `visibilitychange`. |
| TLS certificate missing | The server refuses to start and prints how to create one with mkcert, or how to use the localhost-only HTTP mode. |

## Testing

* `npm test` - unit tests (`node:test`) for the selector, the SDP munging and
  the signalling server.
* `npm run sim` - the end-to-end simulator, see the README.
