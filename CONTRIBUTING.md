# Contributing to Room Relay

Thank you for looking. Room Relay is a small open project, not a product: the
goal is that anyone can turn old phones into a decent meeting-room microphone
and loudspeaker. Help of every size is welcome, including "I tried it with
phone X and this happened".

## Try it in five minutes, without phones

```sh
git clone https://github.com/macrokinetic-ai/room-relay.git
cd room-relay
npm ci
npm test                          # unit tests
npx playwright install chromium   # once
npm run sim                       # five simulated phones, real WebRTC
npm run sim:speaker               # phones as loudspeakers, mute, test voice
```

With real phones: [docs/macos-setup.md](docs/macos-setup.md) and
[docs/iphone.md](docs/iphone.md).

## Where help is wanted

| Area | What is open |
| --- | --- |
| Echo | Measure and reduce echo while the phones play the far end; make *Never pause* (both sides talking) usable. |
| Playback | Keep several phones playing in step. |
| Selection | It can flap when phone voice processing is on; the pause gate opens for a moment inside sentences. |
| Platforms | Windows (VB-CABLE), Linux (PipeWire), Android phones. |
| Packaging | An Electron app (dmg, exe) so nobody needs a terminal. |
| Field tests | More phones, bigger rooms, real Zoom, Teams and Meet calls. |

The issues list has the details. A test report is a real contribution: say
which phones, which OS versions, how far apart, and attach the `notes.json`
and `levels.csv` from a test recording if you can (they hold no sound).

## How the code is laid out

* `server/`: Node.js server, signalling only; no sound passes through it.
* `public/js/hub.js`: the hub page (desktop Chrome): devices, phones, output.
* `public/js/phone.js`: the phone page; must keep working in Safari on iOS 15.
* `lib/selector.js`, `lib/level.js`: microphone choice and automatic volume,
  plain functions with unit tests in `test/`.
* `sim/`: end-to-end checks with headless browsers.

More: [docs/architecture.md](docs/architecture.md).

## Ground rules

* Keep it private by design: no analytics, no accounts, no external requests,
  nothing recorded unless the host presses *Record a test*.
* No build step and no framework in the pages; strict Content-Security-Policy.
* Words on screen are plain: a host with no audio knowledge must understand them.
* Before a pull request: `npm test`, `npm run sim` and `npm run sim:speaker`
  pass. Add a test for what you change where one fits.
* Never commit certificates, keys, recordings or logs.

## Licence

MIT. By contributing you agree that your contribution is under the same licence.
