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

## Remote-file UX findings (2026-12-10, private sample server)

- **Subtitle scan is slow on large remote MKVs**: a 1.39 GB episode took
  **229 s** (~3.8 min) to scan; cues appeared only after the whole file was
  downloaded (253 cues). Added scan block/HEAD timeouts, retries and a
  progress log, but the UX is still poor. Ideas: piggyback subtitle packets
  on the normal playback reads, cache cues, or show a clear progress/spinner
  in the UI.
- **HEVC in Firefox**: `about:support` has HEVC hardware decoding, but
  Firefox **WebCodecs does not support HEVC** (`hvc1…` unsupported), so the
  player falls back to the WASM libde265 decoder: 1080p HEVC runs at
  ~17–20 fps (42% frames dropped). Hardware HEVC is only exposed through
  native `<video>` in Firefox. Options: optional native `<video>` fallback
  for HEVC, or recommend Chromium for HEVC MKVs.
- **Background window**: audio and the worker pipeline kept running, but the
  UI clock/progress were driven by rAF and appeared frozen. The UI is now
  refreshed from the 200 ms media-time interval too (throttled in background
  but still advancing).
- **Remote seeks**: repeated `No packets available after seek` and a 10 s
  video stall were observed after seeking a large remote MKV. Added read/
  seek RPC timeouts (8 s/10 s), a pump watchdog (10 s) and a recovery path
  that re-anchors and restarts feeds/render loop on failed seeks. To retest.
- AAC audio-track switch on a remote MKV (two AAC tracks): ~1.25 s, playback
  continued, no freeze. AC-3 switch issues above remain.
- Diagnostics: `[stats]` now shows `retries N` (Range retries/stream
  timeouts) to distinguish server stalls from CPU contention.
