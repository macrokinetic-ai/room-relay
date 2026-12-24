# macOS setup

This guide sets up a laptop running macOS as the room-relay hub, with the
meeting app (for example Teams or Meet) using room-relay as its microphone.

You need: Node.js 24, desktop Chrome, [Homebrew](https://brew.sh) (or the
installers linked from each tool's site), and the phones on the same Wi-Fi as
the laptop.

> Use a network where devices can reach each other. Guest and many corporate
> Wi-Fi networks isolate clients; the phones then cannot connect to the hub.
> A small dedicated router or a phone hotspot works.

## 1. Virtual audio devices (BlackHole)

[BlackHole](https://github.com/ExistentialAudio/BlackHole) is a free virtual
audio driver. room-relay plays the selected microphone into it, and the meeting
app records from it.

```sh
brew install --cask blackhole-2ch    # hub output -> meeting app microphone
brew install --cask blackhole-16ch   # optional: meeting app speaker -> hub (far end)
```

Two separate devices matter: **never use the same BlackHole device as the hub
output and as the far-end source**, or the room hears itself in a loop.

## 2. Local HTTPS certificate (mkcert)

Phones only allow microphone access on HTTPS pages. [mkcert](https://github.com/FiloSottile/mkcert)
creates a local certificate authority (CA) and a certificate signed by it.

```sh
brew install mkcert
mkcert -install        # adds the local CA to this Mac's keychain (once)
```

Create the certificate for this laptop. `npm run certs` runs mkcert for
`localhost`, `127.0.0.1`, `::1`, `<hostname>.local` and the laptop's current
LAN IP address, and writes `certs/cert.pem` and `certs/key.pem`:

```sh
npm run certs
# or by hand, with your own LAN IP (ipconfig getifaddr en0):
mkcert -cert-file certs/cert.pem -key-file certs/key.pem localhost 127.0.0.1 ::1 192.168.1.23
```

If the laptop's IP address changes, run it again and restart the server. The
`certs/` folder is ignored by git; never commit certificates or keys.

## 3. Trust the CA on the phones (test devices only)

> **Only do this on test devices you control, and remove the CA afterwards.**
> A device that trusts this CA will trust any certificate made with it. The
> CA's private key (`rootCA-key.pem`) stays on the laptop: never copy it to a
> phone or share it.

Find the CA file:

```sh
mkcert -CAROOT     # the folder that holds rootCA.pem
```

Copy **`rootCA.pem`** (not `rootCA-key.pem`) to the phone, for example by USB,
a file share or a cloud drive.

**Android** (menu names vary by vendor and version):
1. Settings > Security (or Security & privacy) > More security settings >
   Encryption & credentials > Install a certificate > **CA certificate**.
2. Confirm the warning and pick `rootCA.pem`.
3. To remove it later: Encryption & credentials > Trusted credentials > User.

**iOS:**
1. Open `rootCA.pem` on the device (for example from the Files app) and allow
   it to download the profile.
2. Settings > General > VPN & Device Management > the downloaded profile >
   **Install**.
3. Settings > General > About > **Certificate Trust Settings** > turn on
   **full trust** for the mkcert root certificate. Without this step the
   browser still rejects the certificate.
4. To remove it later: Settings > General > VPN & Device Management > the
   profile > Remove Profile.

## 4. Start room-relay

```sh
npm ci
npm start
```

macOS may ask whether Node may accept incoming network connections: allow it,
or the phones cannot reach the laptop.

Open **https://localhost:8443/hub** in Chrome on the laptop (the hub page only
works on the machine running the server), click **Start** and allow the
one-time microphone prompt (it lets Chrome list audio devices by name; the
probe track is stopped at once).

* In **Sound settings**, **Send the room's sound to:** choose **BlackHole 2ch**.
* In the meeting app's audio settings, choose **BlackHole 2ch** as the
  microphone.

Scan the QR code with each phone, open the link, tap **Start
microphone**. Keep each phone's page open, in front and unlocked.

## 5. Getting the far-end audio into the hub

The hub needs to hear the far end for half-duplex gating (mute the room mics
while the remote side talks), and to play it on a phone if you use a phone as
the speaker. Pick one of these set-ups:

**A. Laptop speaker + gating (typical).**
1. Open *Audio MIDI Setup* (Applications > Utilities), click **+** >
   **Create Multi-Output Device**, tick the laptop's speakers (or the room
   speaker) **and BlackHole 16ch**. Tick *Drift Correction* for BlackHole.
2. In the meeting app, set the speaker to this Multi-Output Device.
3. On the hub: **Listen to the people online from** = `Input: BlackHole 16ch`,
   **While the people online talk** = Pause the room microphones, **Play the people online on** = This computer.

**B. One phone as the speaker.**
1. In the meeting app, set the speaker to **BlackHole 16ch**.
2. On the hub: **Listen to the people online from** = `Input: BlackHole 16ch`,
   **Play the people online on** = the phone you want to play it. Only that phone plays
   the far end; it should sit away from the other phones. If it is your only
   phone, follow [iphone.md](iphone.md) instead.

**C. Meeting in a browser tab.** Choose **Browser tab or window audio...** as
the far-end source and share the meeting tab with *Share tab audio* ticked.
(Chrome can capture a tab's audio; it cannot capture another app's audio.)

**D. Headphones.** If nobody in the room listens on a loudspeaker (for example
one person on headphones while the room is only recorded), choose
**Never pause**: no gating at all. This is the clean baseline.

Limits: gating is half-duplex. While the far end talks the room is muted, so
people in the room cannot interrupt. There is no acoustic echo cancellation
in v0.1.0. If the far-end reference is silent or missing (wrong device,
meeting app speaker changed), nothing is gated: watch the **Far end** meter on
the hub. Use **Keep them paused** / **Keep the microphones on** to override.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| The server exits with "TLS certificate not found" | Run `npm run certs` (see step 2). |
| The phone says the connection is not private | The phone does not trust the mkcert CA (step 3), or the certificate does not include the address in the QR link: run `npm run certs` again. |
| "Microphone permission was refused" | Allow the microphone for this site in the phone browser's site settings, then rejoin. |
| Phone stays on "Connecting" | Client isolation on the Wi-Fi, or the macOS firewall is blocking Node. |
| The meeting app hears nothing | **Send the room's sound to** must be BlackHole 2ch and the meeting app's microphone must be BlackHole 2ch. Check the hub's **Sound to meeting** meter. |
| The room hears an echo / feedback | The same BlackHole device is used for hub output and far-end source, or the hub output is set to the laptop speakers. |
| A phone's microphone stops when its screen locks | Expected on iOS and many Android phones: keep the page in front and the screen on (the page asks for a screen wake lock). |
