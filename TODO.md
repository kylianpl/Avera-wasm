# TODO

## Fixed (2026-12-10)

- **4K60 playback stalls** (diagnostic): a clean 18 s run now shows
  `ioRetries=0` and ~60 fps, so the remote server/connection was not
  provably stalling on its own; earlier freezes coincided with heavy local
  test load (multiple browsers/CPU) and the player had no timeout, so any
  hiccup used to freeze the whole pipeline. The retry counter is exposed in
  `[stats]` to tell server stalls from CPU contention.
- **HTTP Range requests (or the long-lived stream)
  could hang for seconds; the demux position and I/O froze together, and
  video `fed/out` stopped. Added a 6 s abort timeout with 3 attempts per
  block (`app/demux-worker.js`) and a 6 s read timeout on the stream.
  Headed Firefox (Wayland, RX 6800) now plays BBB 4K60 at ~60 fps with no
  stalls and no drops.
- **Hardware decode confirmed**: `about:support` → Media → Codec Support:
  H264, HEVC, VP9 and AV1 report **Hardware Decoding: Supported** (VP8 HW
  unsupported, as expected).
- **Video-only timing**: without an audio track there is no AudioContext;
  the player falls back to its wall-clock timeline and frames are presented
  against their PTS. Tested with `beta-60s-video.mkv`: ring=null, frames
  advance normally.

## Audio track switch (AC-3) — remaining

- Occasional freeze/unfreeze cycles after switching to AC-3.
- Sometimes the player does not enter the paused/buffering state (possibly
  another thread/worker keeps running).
- AC-3 switches are slower than MP3 (WASM decoder init + demux read:
  ~0.8–3.5 s vs ~0.1–0.3 s). Audio may start slightly before the video and
  the video catches up (short fast-forward).
- Not fixed yet (deferred).

### Ideas

- Preload the E-AC-3/AC-3 WASM decoder at open time.
- Seamless switch: keep the old audio ring/worklet playing until the new
  track is primed, then swap at the same media time.
- Two-audio-track E2E fixture (`tests/fixtures/av-sync-2audio.mkv` is
  ready): switch at 2 s and measure the post-switch A/V offset objectively.
- Investigate pause/stop propagation to the render/presentation loops and
  the demux worker.
