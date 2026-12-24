# room-relay

Turn spare phones into a meeting-room microphone system. Put a few old phones
along a long table, open one web page on each, and your meeting app hears the
phone nearest to whoever is talking, like a conference speakerphone spread
along the whole table.

![The hub dashboard while simulated phones talk in turn](docs/demo.gif)

Demo with sound: [docs/demo.mp4](docs/demo.mp4) (30 s, everything synthetic:
simulated phones, synthetic voice-like audio, the hub's real output).

> A working prototype, looking for people to improve it. Tested end to end with
> simulated phones, and in December 2026 in a real room with an iPhone 6s
> (iOS 15) and an iPhone X as microphones and loudspeakers. Not yet tried in a
> real Zoom, Teams or Meet call, on Windows, or on Android. See
> [what does not work yet](#what-does-not-work-yet) and
> [CONTRIBUTING.md](CONTRIBUTING.md).

## How it works

```
 phone A ──┐
 phone B ──┼── WebRTC audio (Opus, mono, local network only) ──▶ hub page (desktop Chrome on the laptop)
 phone C ──┘                                                      │
      ▲                                                           ▼
      │ signalling only                          selector: picks ONE phone at a time
 room-relay server (Node.js, on the laptop)                       │
                                                                  ▼
                       far-end audio ──▶ gate          output device (e.g. BlackHole 2ch)
                     (half-duplex: mics muted                     │
                      while the far end talks)                    ▼
                                                    meeting app uses it as its microphone
```

* **Server** (`server/`): serves the pages, creates a random session token,
  shows a QR join link and relays WebRTC signalling. No audio goes through it.
* **Phone page**: asks for consent, captures the microphone and streams it to
  the hub. Big mute button, level meter, keeps the screen awake where the
  browser allows it, and warns loudly (red message, vibration, beep) if the
  microphone stops, the page goes to the background or the connection drops.
  It reconnects by itself.
* **Hub page**: receives every phone, runs the selector in an AudioWorklet and
  plays the result into the output device you choose. The dashboard shows each
  phone's name, connection, level, noise floor, speech, mute and which phone
  is live.
* **Selector** (`lib/selector.js`): 20 ms blocks, an energy voice detector with
  an adaptive noise floor per phone. Phones are ranked by how far their speech
  stands above their own room noise; it switches only when another phone is
  4 dB clearer for 150 ms, then holds for 400 ms, with a 10 ms equal-power
  crossfade. Phones are never mixed together except during that
  crossfade. Details: [docs/architecture.md](docs/architecture.md).

## Quick start (macOS)

Shortcut: double-click `start.command`. It checks what is missing, makes the
certificate, starts the server and opens the hub.

By hand: you need Node.js 24, desktop Chrome, mkcert and a virtual audio device
(BlackHole 2ch). Full walkthrough, including trusting the certificate on test
phones: [docs/macos-setup.md](docs/macos-setup.md).

```sh
git clone https://github.com/macrokinetic-ai/room-relay.git
cd room-relay
npm ci

brew install mkcert
mkcert -install          # once per laptop: trust mkcert's local CA
npm run certs            # certificate for localhost + this laptop's LAN IP

npm start
```

1. Open **https://localhost:8443/hub** in Chrome on the laptop and click
   **Start**.
2. In **Sound settings** set **Send the room's sound to** to **BlackHole 2ch**, and choose BlackHole 2ch as the
   microphone in your meeting app.
3. On each phone (on the same Wi-Fi, trusting the mkcert CA), scan the QR code
   on the hub, open the link and type a name such as Table 1 and tap
   **Start microphone**. Keep the
   page open, in front and unlocked.
4. Optional: choose a **Listen to the people online from** source so the phones are muted while
   the remote side talks (half-duplex), or **Never pause** for no gating.

## What works

* Any number of phones up to 16, joining by QR code, with explicit consent.
* One active microphone at a time, chosen by how clearly its speech stands above
  its own background noise, with hysteresis and hold. Phones with different
  microphone gain compare fairly;
  steady noise (fans, projectors) is learned as noise, not speech.
* Automatic volume: raw phone sound is very quiet, so the hub turns each phone
  up to meeting level, with a soft limiter. Only clear speech moves the level.
* Noise suppression on the hub (RNNoise) for fans, air conditioning and hum. It
  does not remove other people talking.
* Test recordings: every phone, the chosen mic and the final sound as aligned
  WAV files, plus the levels the selector saw. Off until you press the button.
* Muting from the phone or from the hub, both ways; the hub skips muted phones.
* The hub is silent on the computer until you choose an output, so its own
  loudspeaker cannot feed the phones (echo).
* A built-in *Test voice* to try the phone loudspeakers without a meeting.
* A phone dropping (crash, Wi-Fi, closed page) does not stop or glitch the
  output: the selector moves on to the next best phone.
* Output to a chosen device (`setSinkId`), so the meeting app sees a single
  microphone.
* Half-duplex gating from a far-end source (an input device or a browser tab),
  with a manual override (automatic / keep on / keep paused) and a *Never pause*
  mode for headphones.
* Playback on the laptop, on one chosen phone, or on all phones at once. The
  chosen phone gets the far end back by itself after a dropped connection or a
  reloaded page.
* One phone as both microphone and speaker: see [docs/iphone.md](docs/iphone.md).
* Loud warnings and automatic reconnects on the phones.

## What does not work yet

* **No full-duplex echo cancellation.** While the far end talks, the room is
  muted; people in the room cannot interrupt (no double-talk).
* **Several phones playing are not kept in step.** *All phones* sends the far
  end to every phone, but each plays it with its own delay (tens of
  milliseconds apart), which can sound like a short echo between them.
* **Phones must stay in the foreground.** On iOS the page must stay in front
  with the screen unlocked; many Android phones also stop the microphone when
  the screen locks. The page asks for a screen wake lock and warns, but it
  cannot keep capturing in the background. A native app would be needed.
* **Browser limits.** HTTPS is required on phones (hence mkcert and trusting
  its CA on test devices). Choosing the output device needs desktop Chrome.
  Chrome can capture a tab's audio but not another app's, so on macOS the
  far end comes in through a virtual device (see the setup guide).
* **No clock-drift compensation or latency tuning yet**, and no measured
  latency on real Wi-Fi.
* Windows and Linux audio routing is not documented or tested yet.
* **Echo while phones play is unmeasured.** *Never pause* relies on each
  phone's own echo cancellation; a phone also hears the other phones'
  loudspeakers.
* A real call through a virtual microphone has not been tried with this build.
* Real-room testing so far: two iPhones, 2.5 to 3 m apart, one talker.

## Privacy

* The phone page asks for explicit consent before the microphone is opened and
  says what happens to the audio.
* **Nothing is recorded** by default. Audio goes from the phones to the hub
  over the local network and on to the output device you chose; it is not
  stored. The hub has a **Record a test** button: while it is on, every phone
  shows a red "Recording" bar, and the files are saved only on the hub computer.
  (The simulator records the hub's output only in its test mode, on
  your machine, to make the demo.)
* No analytics, no accounts, no cookies, no external network requests: no
  CDN, no fonts, no STUN/TURN servers. The pages are served by the laptop with
  a strict Content-Security-Policy (`default-src 'self'`).
* Joining needs the random session token in the QR link; a new one is made
  every time the server starts. The hub page and the token endpoint only work
  on the laptop itself.

## Testing

```sh
npm test                          # unit tests: selector, SDP munging, signalling server
npx playwright install chromium   # once: the headless Chromium used by the simulator
npm run sim                       # end-to-end simulator (about 45 s)
npm run sim:speaker               # one phone as mic and speaker, with dropped connections
```

`npm run sim` starts the server in HTTP mode on 127.0.0.1, opens a hub page and
**five phones, each in its own headless Chromium** with a different synthetic
microphone file (`--use-file-for-fake-audio-capture`), connected with real
WebRTC:

| Phone | What its microphone hears |
| --- | --- |
| Desk A, B, C | voice-like synthetic speech; each person sits at one phone and the others hear them 6 dB quieter per seat |
| Fan corner | steady fan-like noise, louder than the room tone everywhere else |
| Spare (silent) | digital silence (a dead microphone) |

Talkers take turns, Desk C's browser is killed with SIGKILL in the middle of a
sentence, and a far-end test signal is switched on and off. Each phone also
carries its own quiet identification tone between 3.3 and 4.5 kHz (the
synthetic speech has nothing above 2.8 kHz), and the hub's output is analysed
in test mode, which proves that only the selected phone reaches the output.
It checks:

* the selector switches to the right phone each time speech moves, and never
  picks the noise or the dead phone;
* when the active phone is killed, the hub drops it, the selector moves on to
  the nearest phone and the output keeps running;
* only the selected phone's tone is in the output (the others at least 30 dB
  lower), and phones overlap only inside crossfades;
* half-duplex gating: gated while the far end talks, reopened after, and kept
  open with **Keep the microphones on**.

It prints a PASS/FAIL summary and exits non-zero on failure. GitHub Actions
runs `npm test`, `npm run sim` and `npm run sim:speaker` on Ubuntu and macOS with Node.js 24.

`npm run demo` runs the same scenario without the identification tones and
writes `docs/demo.mp4` and `docs/demo.gif` (needs ffmpeg).

## Roadmap

Planned work is tracked as issues labelled
[roadmap-2027](https://github.com/macrokinetic-ai/room-relay/issues?q=label%3Aroadmap-2027);
summary in [docs/roadmap.md](docs/roadmap.md).

## Compatibility

Phones: built for recent mobile Safari on iOS and Chrome on Android (not yet
verified on real phones; see the 2027 roadmap). Hub: desktop Chrome. Server:
Node.js 24 or later.

Product names mentioned in this project are trademarks of their respective
owners. They are used only to describe compatibility; this project is not
affiliated with or endorsed by them.

## Licence and credits

MIT, see [LICENSE](LICENSE). Noise suppression uses
[@sapphi-red/web-noise-suppressor](https://github.com/sapphi-red/web-noise-suppressor)
(MIT), which contains [RNNoise](https://github.com/xiph/rnnoise) (BSD).

Benny Chan – MacroKinetic MediaTech Limited, London
