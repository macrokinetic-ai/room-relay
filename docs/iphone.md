# One old iPhone as the meeting-room microphone and speaker

One iPhone in the middle of the table does both jobs: it hears the room and
plays the remote side. The meeting itself runs on a Mac.

> The software side is tested with simulated phones only. How well a real
> iPhone cancels its own echo in this set-up, and how loud it is, still has to
> be checked on the phone you want to use. Do the check at the end before a
> real meeting.

**You need:** a Mac with Chrome and Node.js 24, an iPhone with a recent iOS
(iOS 17 or later is best: iOS 15
[played calls in Safari too quietly](https://bugs.webkit.org/show_bug.cgi?id=230902)), both on the same Wi-Fi (not a
guest network), and a charger for the iPhone.

## On the Mac, once

1. Install both virtual audio devices and restart the Mac if asked:
   `brew install --cask blackhole-2ch blackhole-16ch`
2. In the room-relay folder:

   ```sh
   npm ci
   brew install mkcert
   mkcert -install
   npm run certs
   ```
3. Open the certificate folder with `open "$(mkcert -CAROOT)"`.

## On the iPhone, once

1. AirDrop **`rootCA.pem`** to the iPhone. Never send `rootCA-key.pem`.
2. **Settings > General > VPN & Device Management**: open the downloaded
   profile and tap **Install**.
3. **Settings > General > About > Certificate Trust Settings**: turn on full
   trust for the mkcert certificate.
4. **Settings > Display & Brightness > Auto-Lock > Never**, and turn on a
   Focus so that calls do not take the microphone.

Use a phone kept for this job. Remove the profile when you stop using it.

## For each meeting

1. On the Mac run `npm start`, open **https://localhost:8443/hub** in Chrome
   and click **Start hub**.
2. Scan the QR code with the iPhone camera, open the link in Safari and tap
   **Allow microphone and join**. Leave the page open and the phone charging.
3. On the hub choose:

   | Setting | Choose |
   | --- | --- |
   | Output | BlackHole 2ch |
   | Far-end audio | Input: BlackHole 16ch |
   | Mode | Never muted |
   | Playback endpoint | Phone: (your iPhone) |
4. In Teams, Meet or another meeting app: **microphone = BlackHole 2ch**,
   **speaker = BlackHole 16ch**.

*Never muted* relies on the iPhone's own echo cancellation, so both sides can
talk at the same time. If the remote side hears itself, change **Mode** to
**Half-duplex**: the room is then muted while they talk.

If you add more phones, use Half-duplex: the other phones cannot cancel sound
that the first one plays.

## Check it before a real meeting

Join a test call from another phone in a different room and check:

- [ ] The other side hears you from every seat.
- [ ] You hear the other side clearly from every seat.
- [ ] The other side does not hear an echo of itself.
- [ ] Both can talk at once without words being cut off.
- [ ] After turning the iPhone's Wi-Fi off and on, sound comes back both ways.
- [ ] After 15 minutes the page is still running and the delay has not grown.
