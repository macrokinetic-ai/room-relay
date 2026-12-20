# Roadmap (2027)

Each item is a GitHub issue labelled `roadmap-2027` with its acceptance
criteria.

1. **Device compatibility: 3 Android + 3 iOS models.** Join, capture, warnings,
   wake lock and reconnect verified on six real phones, old and new.
2. **Central AEC: >= 20 dB echo reduction with far-end-only audio,
   double-talk tested.** Replace half-duplex gating with acoustic echo
   cancellation on the hub so the room can interrupt.
3. **Clock drift: 60 min without delay build-up.** Every phone's clock drifts
   against the hub; measure and compensate so latency stays flat.
4. **Latency: < 150 ms p95 on controlled Wi-Fi.** Measure mouth-to-output
   latency and tune jitter buffers and block sizes.
5. **Multi-speaker playback: 2 endpoints within 5 ms.** Play the far end on
   more than one phone without audible echo between them.
6. **Windows (VB-CABLE) and Linux (PipeWire) routing.** Setup guides and
   tests for routing the hub output into meeting apps on both.
7. **Boardroom field trial: 6-10 m table, 4+ phones.** A real meeting room,
   real people, measured switching accuracy and listener ratings.
8. **Native app feasibility: background audio and screen lock.** Find out
   whether a small native app can keep capturing with the screen locked, and
   what it would cost to maintain.

v0.1.0 limits that these address are listed in the
[README](../README.md#what-does-not-work-yet).
